package dev.codemap.extract

import com.intellij.openapi.progress.ProgressManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.roots.ProjectFileIndex
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.PsiClass
import com.intellij.psi.PsiFile
import com.intellij.psi.PsiManager
import com.intellij.psi.PsiMethod
import dev.codemap.model.CodeGraph
import dev.codemap.model.GraphEdge
import dev.codemap.model.GraphNode
import dev.codemap.model.Kinds
import org.jetbrains.uast.UCallExpression
import org.jetbrains.uast.UCallableReferenceExpression
import org.jetbrains.uast.UClass
import org.jetbrains.uast.UDeclaration
import org.jetbrains.uast.UFile
import org.jetbrains.uast.UMethod
import org.jetbrains.uast.toUElementOfType
import org.jetbrains.uast.visitor.AbstractUastVisitor
import java.util.concurrent.ConcurrentHashMap

/**
 * Builds the code graph from PSI via UAST, so Java and Kotlin share one code path.
 *
 * Results are cached per file and keyed by the file's modification stamp, so a
 * rebuild after an edit re-reads only the files that changed.
 */
class GraphExtractor(private val project: Project) {

    private class FileGraph(val stamp: Long, val nodes: List<GraphNode>, val edges: Map<EdgeKey, Int>, val decls: List<Decl>)
    private data class EdgeKey(val kind: String, val source: String, val target: String)

    private val cache = ConcurrentHashMap<String, FileGraph>()

    fun clearCache() = cache.clear()

    /** Where each class and method of the file sits (text offsets), from the last extraction; null if the file is not mapped. */
    fun declarations(fileUrl: String): List<Decl>? = cache[fileUrl]?.decls

    /** Call inside a read action, in smart mode. */
    fun extract(): CodeGraph {
        val psiManager = PsiManager.getInstance(project)
        val nodes = LinkedHashMap<String, GraphNode>()
        val weights = LinkedHashMap<EdgeKey, Int>()
        val live = HashSet<String>()

        for (vf in sourceFiles()) {
            ProgressManager.checkCanceled()
            val psiFile = psiManager.findFile(vf) ?: continue
            live += vf.url
            val stamp = psiFile.modificationStamp
            val fileGraph = cache[vf.url]?.takeIf { it.stamp == stamp }
                ?: extractFile(vf, psiFile, stamp).also { cache[vf.url] = it }
            fileGraph.nodes.forEach { nodes.putIfAbsent(it.id, it) }
            fileGraph.edges.forEach { (key, w) -> weights.merge(key, w, Int::plus) }
        }
        cache.keys.retainAll(live)

        // Keep only edges inside the project: calls into the JDK or libraries are dropped here.
        val edges = weights.mapNotNull { (k, w) ->
            if (k.source != k.target && k.source in nodes && k.target in nodes) GraphEdge.of(k.source, k.target, k.kind, w) else null
        }
        return CodeGraph(nodes.values.toList(), edges, System.currentTimeMillis())
    }

    private fun sourceFiles(): List<VirtualFile> {
        val index = ProjectFileIndex.getInstance(project)
        val result = ArrayList<VirtualFile>()
        index.iterateContent { vf ->
            ProgressManager.checkCanceled()
            if (!vf.isDirectory &&
                vf.extension in SOURCE_EXTENSIONS &&
                index.isInSourceContent(vf) &&
                !index.isInTestSourceContent(vf)
            ) result += vf
            true
        }
        return result
    }

    private fun extractFile(vf: VirtualFile, psiFile: PsiFile, stamp: Long): FileGraph {
        val uFile = psiFile.toUElementOfType<UFile>() ?: return FileGraph(stamp, emptyList(), emptyMap(), emptyList())
        val nodes = ArrayList<GraphNode>()
        val decls = ArrayList<Decl>()
        val edges = HashMap<EdgeKey, Int>()
        val language = psiFile.language.displayName
        val pkgName = uFile.packageName
        val pkgId = Ids.pkg(pkgName)
        nodes += GraphNode(pkgId, Kinds.PACKAGE, pkgName.ifEmpty { "(default)" })

        fun addEdge(kind: String, source: String, target: String) = edges.merge(EdgeKey(kind, source, target), 1, Int::plus)

        fun visitClass(uClass: UClass) {
            ProgressManager.checkCanceled()
            val psi = uClass.javaPsi
            val classId = Ids.cls(psi) ?: return // anonymous and local classes are folded into their method
            nodes += GraphNode(classId, classKind(psi), psi.name ?: classId, pkgId, vf.url, offsetOf(uClass), language, annotationsOf(uClass))
            // A Kotlin file facade spans the whole file (imports included), so it gets no span of its own.
            val classSource = uClass.sourcePsi
            if (classSource != null && classSource !is PsiFile) decls += Decl(classId, Kinds.CLASS, classSource.textRange.startOffset, classSource.textRange.endOffset)

            psi.superClass?.let(Ids::cls)?.let { addEdge(Kinds.EXTENDS, classId, it) }
            val interfaceEdge = if (psi.isInterface) Kinds.EXTENDS else Kinds.IMPLEMENTS
            psi.interfaces.forEach { iface -> Ids.cls(iface)?.let { addEdge(interfaceEdge, classId, it) } }

            for (uMethod in uClass.methods) {
                if (!isSourceMethod(uMethod)) continue
                val methodId = Ids.method(uMethod.javaPsi) ?: continue
                nodes += GraphNode(methodId, Kinds.METHOD, uMethod.name, classId, vf.url, offsetOf(uMethod), language, annotationsOf(uMethod))
                // A Kotlin primary constructor can map to the whole class; it is covered by the class span.
                val methodSource = uMethod.sourcePsi
                if (methodSource != null && methodSource != classSource) decls += Decl(methodId, Kinds.METHOD, methodSource.textRange.startOffset, methodSource.textRange.endOffset)
                uMethod.accept(CallCollector { target -> addEdge(Kinds.CALLS, methodId, target) })
                // Lets the UI follow a call to an interface/base method into its implementations.
                uMethod.javaPsi.findSuperMethods().forEach { sup -> Ids.method(sup)?.let { addEdge(Kinds.OVERRIDES, methodId, it) } }
            }
            uClass.innerClasses.forEach(::visitClass)
        }

        uFile.classes.forEach(::visitClass)
        return FileGraph(stamp, nodes, edges, decls)
    }

    /** Records every call and method reference inside a method body, lambdas included. */
    private class CallCollector(private val record: (String) -> Unit) : AbstractUastVisitor() {
        override fun visitCallExpression(node: UCallExpression): Boolean {
            node.resolve()?.let(Ids::method)?.let(record)
            return false
        }

        override fun visitCallableReferenceExpression(node: UCallableReferenceExpression): Boolean {
            (node.resolve() as? PsiMethod)?.let(Ids::method)?.let(record)
            return false
        }
    }

    private companion object {
        val SOURCE_EXTENSIONS = setOf("java", "kt")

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

/** A declaration's span in its file, used to map changed lines onto graph nodes. */
data class Decl(val id: String, val kind: String, val start: Int, val end: Int)
