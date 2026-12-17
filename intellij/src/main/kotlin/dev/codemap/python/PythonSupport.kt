package dev.codemap.python

import com.intellij.openapi.progress.ProgressManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.roots.ProjectFileIndex
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VfsUtilCore
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.PsiElement
import com.intellij.psi.PsiFile
import com.intellij.psi.PsiFileFactory
import com.intellij.psi.util.PsiTreeUtil
import com.jetbrains.python.PythonFileType
import com.jetbrains.python.psi.PyCallExpression
import com.jetbrains.python.psi.PyClass
import com.jetbrains.python.psi.PyDecoratorList
import com.jetbrains.python.psi.PyElement
import com.jetbrains.python.psi.PyFile
import com.jetbrains.python.psi.PyFunction
import com.jetbrains.python.psi.PyRecursiveElementVisitor
import com.jetbrains.python.psi.PyReferenceExpression
import com.jetbrains.python.psi.PyTargetExpression
import com.jetbrains.python.psi.resolve.PyResolveContext
import com.jetbrains.python.psi.types.TypeEvalContext
import dev.codemap.extract.FileGraphBuilder
import dev.codemap.extract.LanguageSupport
import dev.codemap.extract.relativePath
import dev.codemap.git.BaseDecl
import dev.codemap.git.LineIndex
import dev.codemap.model.GraphNode
import dev.codemap.model.Kinds

/**
 * Python, read through the Python plugin's PSI. Registered only when that plugin is installed.
 *
 * Ids follow the module path from the source root (or content root, when no source root is marked):
 *  - package `pkg:app.services` for the folder `app/services`;
 *  - class `cls:app.services.orders.OrderService` for a class in `app/services/orders.py`;
 *  - the module's top-level functions go in a box named after the file, `cls:app.services.orders`;
 *  - function `fn:<owner>#name()`. Python has no overloads, so no parameter list is needed.
 * Nested functions and lambdas are folded into the function around them, like Java lambdas.
 */
class PythonSupport : LanguageSupport {

    override fun acceptsName(fileName: String) = fileName.endsWith(".py")

    override fun isMapped(file: VirtualFile, index: ProjectFileIndex): Boolean {
        if (!index.isInContent(file) || index.isExcluded(file) || index.isInLibrary(file) || index.isInTestSourceContent(file)) return false
        val path = "/" + file.path
        return VENDOR_DIRS.none { path.contains(it) } && !isTestPath(path)
    }


    override fun isTest(file: VirtualFile, index: ProjectFileIndex): Boolean =
        index.isInContent(file) && !index.isExcluded(file) && !index.isInLibrary(file) &&
            (index.isInTestSourceContent(file) || isTestPath("/" + file.path))


    override fun extract(file: VirtualFile, psiFile: PsiFile, out: FileGraphBuilder) {
        val pyFile = psiFile as? PyFile ?: return
        val module = moduleName(psiFile.project, file) ?: return
        val language = psiFile.language.displayName
        val pkg = packageOf(module, file.name)
        val pkgId = pkgId(pkg)
        out.node(GraphNode(pkgId, Kinds.PACKAGE, pkg.ifEmpty { "(root)" }))
        val context = TypeEvalContext.codeAnalysis(psiFile.project, psiFile)
        val resolve = PyResolveContext.defaultContext(context)

        fun visitFunction(fn: PyFunction, ownerId: String) {
            ProgressManager.checkCanceled()
            val id = functionId(fn) ?: return
            out.node(GraphNode(id, Kinds.METHOD, fn.name ?: "?", ownerId, file.url, offsetOf(fn), language, decoratorsOf(fn.decoratorList)))
            out.decl(id, Kinds.METHOD, fn.textRange.startOffset, fn.textRange.endOffset)
            val ownClass = fn.containingClass?.let(::classId)
            val calls = CallCollector(resolve, { target, at -> out.edge(Kinds.CALLS, id, target, at) }) { target, at ->
                if (target != ownClass) out.edge(Kinds.USES, id, target, at)
            }
            fn.statementList.accept(calls)
            fn.parameterList.accept(calls) // default values and annotations
            fn.annotation?.accept(calls)
            // self.x in a method: a read, or a write when assigned.
            val owner = fn.containingClass?.let(::classId)
            if (owner != null) fn.statementList.accept(FieldCollector { name, write, at -> out.edge(if (write) Kinds.WRITES else Kinds.READS, id, "fld:${owner.removePrefix("cls:")}#$name", at) })
            // An override points at the method it replaces, so the UI can follow calls into implementations.
            val cls = fn.containingClass
            val name = fn.name
            if (cls != null && name != null && name !in SPECIAL_NO_OVERRIDE) {
                cls.getAncestorClasses(context).firstNotNullOfOrNull { it.findMethodByName(name, false, context) }
                    ?.let(::functionId)?.let { out.edge(Kinds.OVERRIDES, id, it) }
            }
        }

        fun visitClass(cls: PyClass) {
            ProgressManager.checkCanceled()
            val id = classId(cls) ?: return
            val kind = if (cls.superClassExpressions.any { it.text.substringBefore('[') in ABSTRACT_BASES }) Kinds.INTERFACE else Kinds.CLASS
            out.node(GraphNode(id, kind, cls.name ?: "?", pkgId, file.url, offsetOf(cls), language, decoratorsOf(cls.decoratorList)))
            out.decl(id, Kinds.CLASS, cls.textRange.startOffset, cls.textRange.endOffset)
            for (sup in cls.getSuperClasses(context)) {
                val supId = classId(sup) ?: continue
                val supIsAbstract = sup.superClassExpressions.any { it.text.substringBefore('[') in ABSTRACT_BASES }
                out.edge(if (supIsAbstract && kind != Kinds.INTERFACE) Kinds.IMPLEMENTS else Kinds.EXTENDS, id, supId)
            }
            // Fields: class attributes and the attributes its methods assign on self.
            val seen = HashSet<String>()
            for (attr in cls.classAttributes + cls.instanceAttributes) {
                val name = attr.name ?: continue
                if (name.startsWith("__") || !seen.add(name)) continue
                out.node(GraphNode("fld:${id.removePrefix("cls:")}#$name", Kinds.FIELD, name, id, file.url, attr.textOffset, language))
            }
            // The class body outside its methods: class attributes such as `introspection_class = OracleIntrospection`.
            val body = CallCollector(resolve, { _, _ -> }) { target, at -> if (target != id) out.edge(Kinds.USES, id, target, at) }
            for (statement in cls.statementList.statements) if (statement !is PyFunction && statement !is PyClass) statement.accept(body)
            cls.methods.forEach { visitFunction(it, id) }
            cls.nestedClasses.forEach(::visitClass)
        }

        pyFile.topLevelClasses.forEach(::visitClass)
        val functions = pyFile.topLevelFunctions
        if (functions.isNotEmpty()) {
            val moduleId = "cls:$module"
            out.node(GraphNode(moduleId, Kinds.CLASS, file.name, pkgId, file.url, 0, language))
            // The module box owns everything outside its classes and functions: imports and module-level code.
            out.decl(moduleId, Kinds.CLASS, 0, psiFile.textLength)
            functions.forEach { visitFunction(it, moduleId) }
        }
    }

    override fun enclosing(element: PsiElement): String? =
        // Nested functions are folded into the outermost one, which functionId resolves.
        PsiTreeUtil.getParentOfType(element, PyFunction::class.java, false)?.let(::functionId)
            ?: PsiTreeUtil.getParentOfType(element, PyClass::class.java, false)?.let(::classId)

    override fun baseDeclarations(project: Project, path: String, text: String): List<BaseDecl> {
        val module = moduleNameForPath(project, path) ?: return emptyList()
        val fileName = path.substringAfterLast('/')
        val pkg = packageOf(module, fileName)
        val file = PsiFileFactory.getInstance(project).createFileFromText(fileName, PythonFileType.INSTANCE, text) as? PyFile
            ?: return emptyList()
        val lines = LineIndex(text)
        val out = ArrayList<BaseDecl>()
        fun visitClass(cls: PyClass, prefix: String) {
            val name = cls.name ?: return
            val q = "$prefix.$name"
            out += BaseDecl(Kinds.CLASS, q, name, pkg, Kinds.CLASS, lines.startLine(cls), lines.endLine(cls))
            cls.methods.forEach { m -> m.name?.let { out += BaseDecl(Kinds.METHOD, q, it, pkg, "", lines.startLine(m), lines.endLine(m)) } }
            cls.nestedClasses.forEach { visitClass(it, q) }
        }
        file.topLevelClasses.forEach { visitClass(it, module) }
        file.topLevelFunctions.forEach { f ->
            f.name?.let { out += BaseDecl(Kinds.METHOD, module, it, pkg, "", lines.startLine(f), lines.endLine(f)) }
        }
        return out
    }

    /**
     * Calls and references to functions inside a function body; nested functions and lambdas count
     * for it. Each is recorded with the offset of the called name, where a click on the line goes.
     */
    private class CallCollector(
        private val resolve: PyResolveContext,
        private val record: (String, Int) -> Unit,
        /** A class named without being called: a type, an isinstance check, a class kept in a variable. */
        private val recordUse: (String, Int) -> Unit,
    ) : PyRecursiveElementVisitor() {
        override fun visitPyCallExpression(node: PyCallExpression) {
            ProgressManager.checkCanceled()
            val at = (node.callee as? PyReferenceExpression)?.nameElement?.psi?.textOffset ?: node.textOffset
            for (callee in node.multiResolveCalleeFunction(resolve)) {
                val target = when (callee) {
                    is PyFunction -> functionId(callee)
                    is PyClass -> callee.findInitOrNew(false, null)?.let(::functionId)
                    else -> null
                }
                if (target != null) record(target, at)
            }
            // The callee was handled above; its arguments may still call or pass functions.
            node.argumentList?.accept(this)
            (node.callee as? PyReferenceExpression)?.qualifier?.accept(this)
        }

        override fun visitPyReferenceExpression(node: PyReferenceExpression) {
            // A function passed as a value (a callback): count it as a call, like a Java method reference.
            if (node.parent !is PyCallExpression || (node.parent as PyCallExpression).callee != node) {
                val at = node.nameElement?.psi?.textOffset ?: node.textOffset
                when (val target = node.getReference(resolve).resolve()) {
                    is PyFunction -> functionId(target)?.let { record(it, at) }
                    is PyClass -> classId(target)?.let { recordUse(it, at) }
                }
            }
            super.visitPyReferenceExpression(node)
        }

        override fun visitPyDecoratorList(node: PyDecoratorList) {} // decorators run at import, not when the function runs
        override fun visitPyClass(node: PyClass) {} // a class defined inside a function is not mapped
    }

    /** `self.name` uses inside a method body; nested functions count for it. */
    private class FieldCollector(private val record: (String, Boolean, Int) -> Unit) : PyRecursiveElementVisitor() {
        override fun visitPyTargetExpression(node: PyTargetExpression) {
            if (node.qualifier?.text == "self") node.name?.let { record(it, true, node.textOffset) }
            super.visitPyTargetExpression(node)
        }

        override fun visitPyReferenceExpression(node: PyReferenceExpression) {
            // self.save() is a call, not a field read.
            val call = node.parent as? PyCallExpression
            if (node.qualifier?.text == "self" && call?.callee != node) node.name?.let { record(it, false, node.nameElement?.psi?.textOffset ?: node.textOffset) }
            super.visitPyReferenceExpression(node)
        }

        override fun visitPyClass(node: PyClass) {}
    }

    companion object {
        private val VENDOR_DIRS = listOf("/site-packages/", "/.venv/", "/venv/", "/.tox/", "/node_modules/", "/__pycache__/")

        /** Base classes that make a class an interface on the map. */
        private val ABSTRACT_BASES = setOf("ABC", "abc.ABC", "Protocol", "typing.Protocol", "typing_extensions.Protocol")

        /** Methods every class has; an "override" of them says nothing about the design. */
        private val SPECIAL_NO_OVERRIDE = setOf("__init__", "__new__", "__repr__", "__str__", "__eq__", "__hash__")

        /** Decorators that describe the function's shape rather than who calls it. */
        private val IGNORED_DECORATORS = setOf("staticmethod", "classmethod", "property", "abstractmethod", "abc.abstractmethod", "override", "typing.override", "functools.wraps", "wraps")

        fun isTestPath(path: String): Boolean {
            val name = path.substringAfterLast('/')
            return path.contains("/tests/") || path.contains("/test/") ||
                name.startsWith("test_") || name.endsWith("_test.py") || name == "conftest.py"
        }

        fun pkgId(pkg: String) = "pkg:" + pkg.ifEmpty { "<root>" }

        fun packageOf(module: String, fileName: String): String =
            if (fileName == "__init__.py") module else module.substringBeforeLast('.', "")

        /** Dotted module name, from the source root (or content root) to the file. */
        fun moduleName(project: Project, file: VirtualFile): String? {
            val index = ProjectFileIndex.getInstance(project)
            val root = index.getSourceRootForFile(file) ?: index.getContentRootForFile(file) ?: return null
            val rel = VfsUtilCore.getRelativePath(file, root, '/') ?: return null
            return toModule(rel)
        }

        /** [moduleName] for a path that may no longer exist: the nearest existing folder decides the root. */
        fun moduleNameForPath(project: Project, path: String): String? {
            val index = ProjectFileIndex.getInstance(project)
            return relativePath(path) { index.getSourceRootForFile(it) ?: index.getContentRootForFile(it) }?.let(::toModule)
        }

        private fun toModule(relPath: String): String {
            val noExt = relPath.removeSuffix(".py")
            val module = noExt.removeSuffix("/__init__").let { if (it == "__init__") "" else it }
            return module.replace('/', '.')
        }

        fun classId(cls: PyClass): String? {
            val file = cls.containingFile?.virtualFile ?: return null
            val module = moduleName(cls.project, file) ?: return null
            val path = ArrayList<String>()
            var c: PyClass? = cls
            while (c != null) {
                path.add(0, c.name ?: return null)
                c = PsiTreeUtil.getParentOfType(c, PyClass::class.java, true)
            }
            if (PsiTreeUtil.getParentOfType(cls, PyFunction::class.java, true) != null) return null // local class
            return "cls:" + listOf(module).plus(path).filter { it.isNotEmpty() }.joinToString(".")
        }

        /** The function's id, or its outermost enclosing function's id for a nested function. */
        fun functionId(fn: PyFunction): String? {
            var outer = fn
            while (true) outer = PsiTreeUtil.getParentOfType(outer, PyFunction::class.java, true) ?: break
            val name = outer.name ?: return null
            val cls = outer.containingClass
            val owner = if (cls != null) classId(cls)?.removePrefix("cls:") ?: return null
            else {
                val file = outer.containingFile?.virtualFile ?: return null
                moduleName(outer.project, file) ?: return null
            }
            // A property's getter and setter share a name: number the later ones.
            val siblings = (cls?.methods?.toList() ?: (outer.containingFile as? PyFile)?.topLevelFunctions.orEmpty())
                .filter { it.name == name }
            val index = siblings.indexOf(outer)
            val suffix = if (index > 0) "~${index + 1}" else ""
            return "fn:$owner#$name()$suffix"
        }

        fun offsetOf(e: PyElement): Int = (e as? com.intellij.psi.PsiNameIdentifierOwner)?.nameIdentifier?.textOffset ?: e.textOffset

        fun decoratorsOf(list: PyDecoratorList?): List<String>? =
            list?.decorators
                ?.mapNotNull { it.qualifiedName?.toString() }
                ?.filter { it !in IGNORED_DECORATORS && !it.endsWith(".setter") && !it.endsWith(".getter") && !it.endsWith(".deleter") }
                ?.distinct()
                ?.ifEmpty { null }
    }
}
