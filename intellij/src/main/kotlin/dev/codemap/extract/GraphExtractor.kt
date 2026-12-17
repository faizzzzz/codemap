package dev.codemap.extract

import com.intellij.openapi.progress.ProgressManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.roots.ProjectFileIndex
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.PsiManager
import dev.codemap.model.CallSite
import dev.codemap.model.CodeGraph
import dev.codemap.model.GraphEdge
import dev.codemap.model.GraphNode
import java.util.concurrent.ConcurrentHashMap

/**
 * Builds the code graph from PSI. Each file is read by the [LanguageSupport] that accepts it
 * (Java and Kotlin through UAST; Python when the Python plugin is installed).
 *
 * Results are cached per file and keyed by the file's modification stamp, so a
 * rebuild after an edit re-reads only the files that changed.
 */
class GraphExtractor(private val project: Project) {

    private class FileGraph(
        val stamp: Long,
        val nodes: List<GraphNode>,
        val edges: Map<FileGraphBuilder.EdgeKey, Int>,
        val sites: Map<FileGraphBuilder.EdgeKey, List<CallSite>>,
        val decls: List<Decl>,
    )

    private val cache = ConcurrentHashMap<String, FileGraph>()

    fun clearCache() = cache.clear()

    /** Files the last [extract] read again (new or changed), and why the first few were: for the log. */
    @Volatile var lastReread = 0
        private set

    /** Where each class and method of the file sits (text offsets), from the last extraction; null if the file is not mapped. */
    fun declarations(fileUrl: String): List<Decl>? = cache[fileUrl]?.decls

    /** Call inside a read action, in smart mode. */
    fun extract(): CodeGraph {
        val psiManager = PsiManager.getInstance(project)
        val nodes = LinkedHashMap<String, GraphNode>()
        val weights = LinkedHashMap<FileGraphBuilder.EdgeKey, Int>()
        val sites = HashMap<FileGraphBuilder.EdgeKey, MutableList<CallSite>>()
        val live = HashSet<String>()
        var reread = 0

        for ((vf, language) in sourceFiles()) {
            ProgressManager.checkCanceled()
            val psiFile = psiManager.findFile(vf) ?: continue
            live += vf.url
            val stamp = psiFile.modificationStamp
            val fileGraph = cache[vf.url]?.takeIf { it.stamp == stamp }
                ?: FileGraphBuilder(vf.url).also { reread++; language.extract(vf, psiFile, it) }
                    .let { FileGraph(stamp, it.nodes, it.edges, it.sites, it.decls) }
                    .also { cache[vf.url] = it }
            fileGraph.nodes.forEach { nodes.putIfAbsent(it.id, it) }
            fileGraph.edges.forEach { (key, w) -> weights.merge(key, w, Int::plus) }
            fileGraph.sites.forEach { (key, s) ->
                val all = sites.getOrPut(key) { ArrayList() }
                if (all.size < GraphEdge.MAX_SITES) all += s.take(GraphEdge.MAX_SITES - all.size)
            }
        }
        cache.keys.retainAll(live)
        lastReread = reread

        // Keep only edges inside the project: calls into the standard library or dependencies are dropped here.
        val edges = weights.mapNotNull { (k, w) ->
            if (k.source != k.target && k.source in nodes && k.target in nodes) GraphEdge.of(k.source, k.target, k.kind, w, sites[k]) else null
        }
        return CodeGraph(nodes.values.toList(), edges, System.currentTimeMillis())
    }

    private fun sourceFiles(): List<Pair<VirtualFile, LanguageSupport>> {
        val index = ProjectFileIndex.getInstance(project)
        val languages = LanguageSupport.EP.extensionList
        val result = ArrayList<Pair<VirtualFile, LanguageSupport>>()
        index.iterateContent { vf ->
            ProgressManager.checkCanceled()
            if (!vf.isDirectory) {
                val language = languages.firstOrNull { it.accepts(vf) }
                if (language != null && language.isMapped(vf, index)) result += vf to language
            }
            true
        }
        return result
    }
}

/** A declaration's span in its file, used to map changed lines onto graph nodes. */
data class Decl(val id: String, val kind: String, val start: Int, val end: Int)
