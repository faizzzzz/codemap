package dev.codemap.extract

import com.intellij.openapi.progress.ProgressManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.PsiClass
import com.intellij.psi.PsiElement
import com.intellij.psi.PsiFile
import com.intellij.psi.PsiMethod
import dev.codemap.git.BaseDecl
import dev.codemap.git.BaseDeclarations
import dev.codemap.model.GraphNode
import dev.codemap.model.Kinds
import org.jetbrains.uast.UCallExpression
import org.jetbrains.uast.UCallableReferenceExpression
import org.jetbrains.uast.UClass
import org.jetbrains.uast.UDeclaration
import org.jetbrains.uast.UFile
import org.jetbrains.uast.UMethod
import org.jetbrains.uast.toUElementOfType
import com.intellij.psi.PsiField
import org.jetbrains.uast.UBinaryExpression
import org.jetbrains.uast.UExpression
import org.jetbrains.uast.UField
import org.jetbrains.uast.UQualifiedReferenceExpression
import org.jetbrains.uast.USimpleNameReferenceExpression
import org.jetbrains.uast.UUnaryExpression
import org.jetbrains.uast.UastBinaryOperator
import org.jetbrains.uast.UastPostfixOperator
import org.jetbrains.uast.UastPrefixOperator
import org.jetbrains.uast.toUElement
import org.jetbrains.uast.visitor.AbstractUastVisitor
import org.jetbrains.uast.UClassLiteralExpression
import org.jetbrains.uast.ULocalVariable
import org.jetbrains.uast.UTypeReferenceExpression
import com.intellij.psi.PsiArrayType
import com.intellij.psi.PsiClassType
import com.intellij.psi.PsiType
import com.intellij.psi.PsiWildcardType

/** Java and Kotlin, read through UAST so both share one code path. */
class JvmSupport : LanguageSupport {

    override fun acceptsName(fileName: String) = fileName.substringAfterLast('.', "") in EXTENSIONS

    override fun extract(file: VirtualFile, psiFile: PsiFile, out: FileGraphBuilder) {
        val uFile = psiFile.toUElementOfType<UFile>() ?: return
        val language = psiFile.language.displayName
        val pkgName = uFile.packageName
        val pkgId = Ids.pkg(pkgName)
        out.node(GraphNode(pkgId, Kinds.PACKAGE, pkgName.ifEmpty { "(default)" }))

        fun visitClass(uClass: UClass) {
            ProgressManager.checkCanceled()
            val psi = uClass.javaPsi
            val classId = Ids.cls(psi) ?: return // anonymous and local classes are folded into their method
            out.node(GraphNode(classId, classKind(psi), psi.name ?: classId, pkgId, file.url, offsetOf(uClass), language, annotationsOf(uClass)))
            // A Kotlin file facade spans the whole file (imports included), so it gets no span of its own.
            val classSource = uClass.sourcePsi
            if (classSource != null && classSource !is PsiFile) out.decl(classId, Kinds.CLASS, classSource.textRange.startOffset, classSource.textRange.endOffset)

            psi.superClass?.let(Ids::cls)?.let { out.edge(Kinds.EXTENDS, classId, it) }
            val interfaceEdge = if (psi.isInterface) Kinds.EXTENDS else Kinds.IMPLEMENTS
            psi.interfaces.forEach { iface -> Ids.cls(iface)?.let { out.edge(interfaceEdge, classId, it) } }

            for (uField in uClass.fields) {
                val psiField = uField.javaPsi as? com.intellij.psi.PsiField ?: continue
                // A field's type is something the class uses (injected services, collaborators).
                classesIn(psiField.type).filter { it != classId }.forEach { out.edge(Kinds.USES, classId, it, offsetOf(uField)) }
                // Enum constants and Kotlin's generated fields (object INSTANCE, Companion) are not state worth drawing.
                if (psiField is com.intellij.psi.PsiEnumConstant || psiField.name in GENERATED_FIELDS || psiField.name.startsWith("$")) continue
                val fieldId = Ids.field(psiField) ?: continue
                out.node(GraphNode(fieldId, Kinds.FIELD, uField.name, classId, file.url, offsetOf(uField), language))
            }
            for (uMethod in uClass.methods) {
                if (!isSourceMethod(uMethod)) continue
                val methodId = Ids.method(uMethod.javaPsi) ?: continue
                out.node(GraphNode(methodId, Kinds.METHOD, uMethod.name, classId, file.url, offsetOf(uMethod), language, annotationsOf(uMethod)))
                // A Kotlin primary constructor can map to the whole class; it is covered by the class span.
                val methodSource = uMethod.sourcePsi
                if (methodSource != null && methodSource != classSource) out.decl(methodId, Kinds.METHOD, methodSource.textRange.startOffset, methodSource.textRange.endOffset)
                uMethod.accept(CallCollector(
                    { target, offset -> out.edge(Kinds.CALLS, methodId, target, offset) },
                    { field, write, offset -> out.edge(if (write) Kinds.WRITES else Kinds.READS, methodId, field, offset) },
                    { target, offset -> if (target != classId) out.edge(Kinds.USES, methodId, target, offset) },
                ))
                // Parameter and return types.
                (uMethod.javaPsi.parameterList.parameters.map { it.type } + listOfNotNull(uMethod.javaPsi.returnType))
                    .forEach { t -> classesIn(t).filter { it != classId }.forEach { out.edge(Kinds.USES, methodId, it, offsetOf(uMethod)) } }
                // Lets the UI follow a call to an interface/base method into its implementations.
                uMethod.javaPsi.findSuperMethods().forEach { sup -> Ids.method(sup)?.let { out.edge(Kinds.OVERRIDES, methodId, it) } }
            }
            uClass.innerClasses.forEach(::visitClass)
        }

        uFile.classes.forEach(::visitClass)
    }

    override fun enclosing(element: PsiElement): String? = Ids.enclosing(element)

    override fun baseDeclarations(project: Project, path: String, text: String): List<BaseDecl> =
        BaseDeclarations.parse(project, path.substringAfterLast('/'), text)


    /**
     * Records every call and method reference inside a method body, lambdas included, with the
     * offset of the called name (where the editor should go when the line is clicked).
     */
    private class CallCollector(
        private val record: (String, Int?) -> Unit,
        private val recordField: (String, Boolean, Int?) -> Unit,
        private val recordUse: (String, Int?) -> Unit,
    ) : AbstractUastVisitor() {
        /** A type written in the body: a local's type, a cast, instanceof / is, a class literal. */
        override fun visitTypeReferenceExpression(node: UTypeReferenceExpression): Boolean {
            classesIn(node.type).forEach { recordUse(it, node.sourcePsi?.textOffset) }
            return false
        }

        override fun visitClassLiteralExpression(node: UClassLiteralExpression): Boolean {
            node.type?.let(::classesIn)?.forEach { recordUse(it, node.sourcePsi?.textOffset) }
            return false
        }

        override fun visitLocalVariable(node: ULocalVariable): Boolean {
            classesIn(node.type).forEach { recordUse(it, node.sourcePsi?.textOffset) }
            return false
        }

        /** A name that resolves to a field of a project class: a read, or a write when it is assigned. */
        override fun visitSimpleNameReferenceExpression(node: USimpleNameReferenceExpression): Boolean {
            val resolved = node.resolve() ?: return false
            // A class named in code (Foo.CONSTANT, Foo.staticMethod's qualifier, a Kotlin object).
            if (resolved is PsiClass) { Ids.cls(resolved)?.let { recordUse(it, node.sourcePsi?.textOffset) }; return false }
            val field = (resolved as? PsiField) ?: (resolved.toUElement() as? UField)?.javaPsi as? PsiField ?: return false
            val id = Ids.field(field) ?: return false
            recordField(id, isAssigned(node), node.sourcePsi?.textOffset)
            return false
        }

        private fun isAssigned(node: UExpression): Boolean {
            val expr = (node.uastParent as? UQualifiedReferenceExpression)?.takeIf { it.selector == node } ?: node
            val parent = expr.uastParent
            return (parent is UBinaryExpression && parent.leftOperand == expr && parent.operator is UastBinaryOperator.AssignOperator) ||
                (parent is UUnaryExpression && (parent.operator == UastPrefixOperator.INC || parent.operator == UastPrefixOperator.DEC ||
                    parent.operator == UastPostfixOperator.INC || parent.operator == UastPostfixOperator.DEC))
        }

        override fun visitCallExpression(node: UCallExpression): Boolean {
            val target = node.resolve()?.let(Ids::method) ?: return false
            record(target, (node.methodIdentifier?.sourcePsi ?: node.sourcePsi)?.textOffset)
            return false
        }

        override fun visitCallableReferenceExpression(node: UCallableReferenceExpression): Boolean {
            val target = (node.resolve() as? PsiMethod)?.let(Ids::method) ?: return false
            record(target, node.sourcePsi?.textOffset)
            return false
        }
    }

    private companion object {
        val EXTENSIONS = setOf("java", "kt")
        val GENERATED_FIELDS = setOf("INSTANCE", "Companion")

        /**
         * Kotlin light classes expose generated members (property accessors,
         * data-class componentN/copy) as methods. Their source element is the
         * property, parameter or class rather than a function, so skip them
         * by class name: this avoids a compile-time dependency on the Kotlin plugin.
         */
        val GENERATED_SOURCES = setOf("KtProperty", "KtParameter", "KtPropertyAccessor", "KtClass", "KtObjectDeclaration")

        fun isSourceMethod(m: UMethod): Boolean {
            val source = m.sourcePsi ?: return false
            return m.isConstructor || source.javaClass.simpleName !in GENERATED_SOURCES
        }

        fun classKind(psi: PsiClass) = when {
            psi.isInterface || psi.isAnnotationType -> Kinds.INTERFACE
            psi.isEnum -> Kinds.ENUM
            else -> Kinds.CLASS
        }

        /** Project classes a type names, type arguments and array elements included: `List<Order>` names Order. */
        fun classesIn(type: PsiType): List<String> {
            val out = ArrayList<String>()
            fun walk(t: PsiType) {
                when (t) {
                    is PsiArrayType -> walk(t.componentType)
                    is PsiClassType -> { t.resolve()?.let(Ids::cls)?.let(out::add); t.parameters.forEach(::walk) }
                    is PsiWildcardType -> t.bound?.let(::walk)
                }
            }
            walk(type)
            return out
        }

        fun offsetOf(d: UDeclaration): Int = (d.uastAnchor?.sourcePsi ?: d.sourcePsi)?.textOffset ?: 0

        /** Language and tooling annotations that say nothing about who calls the code. */
        val IGNORED_ANNOTATIONS = setOf(
            "Override", "Deprecated", "SuppressWarnings", "SafeVarargs", "FunctionalInterface",
            "Nullable", "NotNull", "NonNull", "Nonnull", "CheckForNull", "Contract",
            "JvmStatic", "JvmOverloads", "JvmName", "JvmField", "Throws", "Suppress",
        )

        fun annotationsOf(d: UDeclaration): List<String>? =
            d.uAnnotations
                .mapNotNull { it.qualifiedName?.substringAfterLast('.') }
                .filter { it !in IGNORED_ANNOTATIONS }
                .distinct()
                .ifEmpty { null }
    }
}
