package dev.codemap.extract

import com.intellij.ide.structureView.StructureViewTreeElement
import com.intellij.ide.structureView.TreeBasedStructureViewBuilder
import com.intellij.ide.util.treeView.smartTree.TreeElement
import com.intellij.lang.Language
import com.intellij.lang.LanguageStructureViewBuilder
import com.intellij.lang.findUsages.EmptyFindUsagesProvider
import com.intellij.lang.findUsages.LanguageFindUsages
import com.intellij.openapi.fileTypes.FileTypeManager
import com.intellij.openapi.fileTypes.LanguageFileType
import com.intellij.openapi.progress.ProgressManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.roots.ProjectFileIndex
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.vfs.VfsUtilCore
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.ElementDescriptionUtil
import com.intellij.psi.PsiElement
import com.intellij.psi.PsiFile
import com.intellij.psi.PsiFileFactory
import com.intellij.psi.PsiNameIdentifierOwner
import com.intellij.psi.PsiNamedElement
import com.intellij.psi.PsiPolyVariantReference
import com.intellij.psi.PsiRecursiveElementWalkingVisitor
import com.intellij.usageView.UsageViewTypeLocation
import dev.codemap.git.BaseDecl
import dev.codemap.git.LineIndex
import dev.codemap.model.GraphNode
import dev.codemap.model.Kinds
import com.intellij.psi.util.CachedValueProvider
import com.intellij.psi.util.CachedValuesManager

/**
 * Any language the IDE understands, through what every language plugin provides: the Structure view
 * (a file's classes and functions), Find Usages' names for kinds of declaration ("class", "function",
 * "method"...) and reference resolution (what Ctrl+click follows). Languages with a dedicated
 * [LanguageSupport] (Java, Kotlin, Python) are read by that one instead; it is registered last.
 *
 * What it maps: packages from folders, classes, functions (a file's top-level ones in a box named
 * after it), and calls, as references from a function's body to another function. Inheritance and
 * fields need a dedicated support.
 *
 * Ids: class `cls:<path>:<Outer.Inner>`, module box `cls:<path>`, function `fn:<owner>#<name>()`,
 * where <path> is the file's path from its content root.
 */
class GenericSupport : LanguageSupport {

    private class GDecl(
        val element: PsiElement,
        val id: String,
        val kind: String,
        val classKind: String,
        val name: String,
        /** The owning class's or module box's id, for functions; the enclosing class for classes. */
        val owner: String?,
    )

    /**
     * A file's declarations, cached on the file itself and dropped whenever it changes (IntelliJ's
     * CachedValue): used for its own map, for resolving calls into it, and for "follow caret".
     */
    private fun cached(psiFile: PsiFile, rel: String): List<GDecl> =
        CachedValuesManager.getCachedValue(psiFile, DECLS_KEY) {
            CachedValueProvider.Result.create(declarations(psiFile, rel), psiFile)
        }

    override fun acceptsName(fileName: String): Boolean =
        (FileTypeManager.getInstance().getFileTypeByFileName(fileName) as? LanguageFileType)?.language?.let(::isCode) == true

    override fun accepts(file: VirtualFile): Boolean =
        !file.isDirectory && (file.fileType as? LanguageFileType)?.language?.let(::isCode) == true

    override fun isMapped(file: VirtualFile, index: ProjectFileIndex): Boolean {
        if (!index.isInContent(file) || index.isExcluded(file) || index.isInLibrary(file) || index.isInTestSourceContent(file)) return false
        val path = "/" + file.path
        // Build scripts are code too, but not the project's: build.gradle(.kts), settings.gradle, *.kts.
        if (file.name.endsWith(".gradle") || file.name.endsWith(".kts")) return false
        return VENDOR_DIRS.none { path.contains(it) } && !isTestPath(path)
    }

    override fun isTest(file: VirtualFile, index: ProjectFileIndex): Boolean =
        index.isInContent(file) && !index.isExcluded(file) && !index.isInLibrary(file) &&
            (index.isInTestSourceContent(file) || isTestPath("/" + file.path))

    override fun extract(file: VirtualFile, psiFile: PsiFile, out: FileGraphBuilder) {
        val rel = relPath(psiFile.project, file) ?: return
        val decls = cached(psiFile, rel)
        if (decls.isEmpty()) return
        val language = psiFile.language.displayName
        val pkg = rel.substringBeforeLast('/', "")
        val pkgId = "pkg:" + pkg.ifEmpty { "<root>" }
        out.node(GraphNode(pkgId, Kinds.PACKAGE, pkg.ifEmpty { "(root)" }))

        val moduleId = "cls:$rel"
        if (decls.any { it.owner == moduleId }) {
            out.node(GraphNode(moduleId, Kinds.CLASS, file.name, pkgId, file.url, 0, language))
            out.decl(moduleId, Kinds.CLASS, 0, psiFile.textLength)
        }
        for (d in decls) {
            ProgressManager.checkCanceled()
            val range = d.element.textRange
            if (d.kind == Kinds.CLASS) {
                val parent = d.owner ?: pkgId
                // Nested classes sit in the package beside their outer class: the map nests only package ⊃ class.
                out.node(GraphNode(d.id, d.classKind, d.name, if (parent.startsWith("cls:")) pkgId else parent, file.url, offsetOf(d.element), language))
                out.decl(d.id, Kinds.CLASS, range.startOffset, range.endOffset)
            } else {
                out.node(GraphNode(d.id, Kinds.METHOD, d.name, d.owner, file.url, offsetOf(d.element), language))
                out.decl(d.id, Kinds.METHOD, range.startOffset, range.endOffset)
                collectCalls(d) { kind, target, at -> if (target != d.owner) out.edge(kind, d.id, target, at) }
            }
        }
    }

    /** References from a function's body to other functions (calls) and to classes (uses) in the project. */
    private fun collectCalls(fn: GDecl, record: (String, String, Int) -> Unit) {
        fn.element.accept(object : PsiRecursiveElementWalkingVisitor() {
            override fun visitElement(element: PsiElement) {
                ProgressManager.checkCanceled()
                for (ref in element.references) {
                    val targets = if (ref is PsiPolyVariantReference) ref.multiResolve(false).mapNotNull { it.element } else listOfNotNull(ref.resolve())
                    for (target in targets) {
                        val d = declOf(target) ?: continue
                        if (d.id != fn.id) record(if (d.kind == Kinds.METHOD) Kinds.CALLS else Kinds.USES, d.id, element.textRange.startOffset + ref.rangeInElement.startOffset)
                    }
                }
                super.visitElement(element)
            }
        })
    }

    /** The mapped function or class [target] declares (or is the name of). */
    private fun declOf(target: PsiElement): GDecl? {
        val file = target.containingFile?.virtualFile ?: return null
        val decls = declsOf(target.containingFile, file) ?: return null
        fun matches(d: GDecl) = d.element == target || d.element == target.parent || nameOf(d.element) == target
        // A function first: a method's element can sit directly inside its class's element.
        return decls.firstOrNull { it.kind == Kinds.METHOD && matches(it) }
            ?: decls.firstOrNull { it.kind == Kinds.CLASS && (it.element == target || nameOf(it.element) == target) }
    }

    private fun declsOf(psiFile: PsiFile, file: VirtualFile): List<GDecl>? {
        if (!accepts(file) || !isMapped(file, ProjectFileIndex.getInstance(psiFile.project))) return null
        val rel = relPath(psiFile.project, file) ?: return null
        return cached(psiFile, rel)
    }

    override fun enclosing(element: PsiElement): String? {
        val psiFile = element.containingFile ?: return null
        val file = psiFile.virtualFile ?: return null
        val decls = declsOf(psiFile, file) ?: return null
        val at = element.textRange.startOffset
        return decls.filter { it.element.textRange.contains(at) }.minByOrNull { it.element.textLength }?.id
    }

    override fun baseDeclarations(project: Project, path: String, text: String): List<BaseDecl> {
        val rel = relPathFor(project, path) ?: return emptyList()
        val fileName = path.substringAfterLast('/')
        val fileType = FileTypeManager.getInstance().getFileTypeByFileName(fileName)
        val psiFile = PsiFileFactory.getInstance(project).createFileFromText(fileName, fileType, text)
        val lines = LineIndex(text)
        val pkg = rel.substringBeforeLast('/', "")
        val decls = declarations(psiFile, rel)
        val byId = decls.associateBy { it.id }
        return decls.map { d ->
            // DiffAnnotator rebuilds ids as cls:<qname> and fn:<qname>#<name>(removed).
            val qname = if (d.kind == Kinds.CLASS) d.id.removePrefix("cls:") else (d.owner ?: "cls:$rel").removePrefix("cls:")
            BaseDecl(d.kind, qname, d.name, pkg, byId[d.id]?.classKind ?: Kinds.CLASS, lines.startLine(d.element), lines.endLine(d.element))
        }
    }

    /** A file's classes and functions, read from its Structure view. Nested functions fold into the outer one. */
    private fun declarations(psiFile: PsiFile, rel: String): List<GDecl> {
        val builder = LanguageStructureViewBuilder.getInstance().getStructureViewBuilder(psiFile) as? TreeBasedStructureViewBuilder
            ?: return emptyList()
        val model = runCatching { builder.createStructureViewModel(null) }.getOrNull() ?: return emptyList()
        val out = ArrayList<GDecl>()
        val seen = HashSet<PsiElement>()
        val moduleId = "cls:$rel"
        fun walk(node: TreeElement, cls: GDecl?, inFunction: Boolean, depth: Int) {
            if (depth > MAX_DEPTH) return
            for (child in node.children) {
                ProgressManager.checkCanceled()
                val el = (child as? StructureViewTreeElement)?.value as? PsiElement
                if (el == null || !el.isValid || el.containingFile != psiFile || !seen.add(el)) {
                    walk(child, cls, inFunction, depth + 1)
                    continue
                }
                val type = runCatching { ElementDescriptionUtil.getElementDescription(el, UsageViewTypeLocation.INSTANCE) }.getOrDefault("").lowercase()
                val name = nameText(el, child)
                when {
                    FUNCTION_TYPES.any { type.contains(it) } && name != null && !inFunction -> {
                        val owner = cls?.id ?: moduleId
                        val key = owner.removePrefix("cls:")
                        val dup = out.count { it.kind == Kinds.METHOD && it.owner == owner && it.name == name }
                        out += GDecl(el, "fn:$key#$name()" + if (dup > 0) "~${dup + 1}" else "", Kinds.METHOD, "", name, owner)
                        walk(child, cls, true, depth + 1)
                    }
                    CLASS_TYPES.any { type.contains(it) } && name != null && !inFunction -> {
                        val path = if (cls != null) "${cls.id.substringAfterLast(':')}.$name" else name
                        val classKind = when {
                            INTERFACE_TYPES.any { type.contains(it) } -> Kinds.INTERFACE
                            type.contains("enum") -> Kinds.ENUM
                            else -> Kinds.CLASS
                        }
                        val d = GDecl(el, "cls:$rel:$path", Kinds.CLASS, classKind, name, cls?.id)
                        out += d
                        walk(child, d, false, depth + 1)
                    }
                    else -> walk(child, cls, inFunction, depth + 1)
                }
            }
        }
        try {
            walk(model.root, null, false, 0)
        } finally {
            Disposer.dispose(model)
        }
        return out
    }

    companion object {
        private val DECLS_KEY = com.intellij.openapi.util.Key.create<com.intellij.psi.util.CachedValue<List<GDecl>>>("codemap.declarations")
        /** Find Usages' kind names, across languages, that make a declaration a function or a class. */
        private val FUNCTION_TYPES = listOf("method", "function", "constructor", "procedure", "func")
        private val CLASS_TYPES = listOf("class", "interface", "struct", "trait", "enum", "object", "record", "protocol", "module", "union", "impl", "mixin", "extension")
        private val INTERFACE_TYPES = listOf("interface", "trait", "protocol")

        /** Markup, data and configuration formats have structure views too, but no code to map. */
        private val NOT_CODE = setOf(
            "TEXT", "XML", "HTML", "XHTML", "JSON", "JSON5", "JSONLines", "yaml", "CSS", "SCSS", "SASS", "LESS", "Markdown",
            "Properties", "TOML", "Dockerfile", "Ini", "EditorConfig", "SVG", "DTD", "RegExp", "GitIgnore", "Manifest", "jsonc",
        )
        private val VENDOR_DIRS = listOf(
            "/node_modules/", "/vendor/", "/dist/", "/build/", "/out/", "/target/", "/bin/", "/obj/",
            "/.venv/", "/venv/", "/__pycache__/", "/.git/", "/.idea/", "/.gradle/",
        )
        private const val MAX_DEPTH = 12

        fun isCode(language: Language): Boolean =
            language.id !in NOT_CODE && language.baseLanguage?.id !in setOf("XML", "HTML") &&
                LanguageStructureViewBuilder.getInstance().forLanguage(language) != null &&
                LanguageFindUsages.INSTANCE.forLanguage(language).let { it != null && it !is EmptyFindUsagesProvider }

        /** Test files by the common conventions: test folders, test_*, *_test, *Test, *.spec.*, *.test.*. */
        fun isTestPath(path: String): Boolean {
            val name = path.substringAfterLast('/')
            val base = name.substringBefore('.')
            return path.contains("/test/") || path.contains("/tests/") || path.contains("/__tests__/") || path.contains("/spec/") ||
                base.startsWith("test_") || base.endsWith("_test") || base.endsWith("Test") || base.endsWith("Tests") ||
                name.contains(".spec.") || name.contains(".test.")
        }

        private fun nameOf(e: PsiElement): PsiElement? = (e as? PsiNameIdentifierOwner)?.nameIdentifier

        private fun offsetOf(e: PsiElement): Int = nameOf(e)?.textOffset ?: e.textOffset

        /** The declaration's name, or the Structure view's text for it without a parameter list. */
        private fun nameText(e: PsiElement, node: TreeElement): String? {
            val named = (e as? PsiNamedElement)?.name
            if (!named.isNullOrBlank()) return named
            return node.presentation.presentableText?.substringBefore('(')?.trim()?.takeIf { it.isNotEmpty() }
        }

        /** The file's path from its content root, with forward slashes. */
        fun relPath(project: Project, file: VirtualFile): String? {
            val root = ProjectFileIndex.getInstance(project).getContentRootForFile(file) ?: return null
            return VfsUtilCore.getRelativePath(file, root, '/')
        }

        /** [relPath] for a path that may no longer exist: the nearest existing folder decides the root. */
        fun relPathFor(project: Project, path: String): String? =
            relativePath(path) { ProjectFileIndex.getInstance(project).getContentRootForFile(it) }
    }
}
