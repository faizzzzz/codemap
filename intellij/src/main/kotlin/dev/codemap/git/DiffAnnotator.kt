package dev.codemap.git

import com.intellij.diff.comparison.ComparisonManager
import com.intellij.diff.comparison.ComparisonPolicy
import com.intellij.diff.comparison.DiffTooBigException
import com.intellij.openapi.diagnostic.thisLogger
import com.intellij.openapi.progress.DumbProgressIndicator
import com.intellij.openapi.progress.ProgressManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.psi.PsiManager
import dev.codemap.extract.GraphExtractor
import dev.codemap.extract.LanguageSupport
import dev.codemap.model.CodeGraph
import dev.codemap.model.Comparison
import dev.codemap.model.GraphNode
import dev.codemap.model.Kinds
import java.util.BitSet

/**
 * Marks the live graph with what changed since the base revision.
 *
 * Each changed file's base text is line-diffed against its current (in-editor) text, ignoring
 * whitespace. Changed lines are then mapped onto declaration spans:
 *  - every line of a method new → added; some lines changed → modified;
 *  - a class is modified only by changes outside its methods (fields, annotations, header);
 *  - a base declaration whose lines were all deleted, with no namesake left, → removed
 *    (added to the graph as a "ghost" node so the review can show it).
 *
 * Edges touching an added node are marked added. Calls removed from modified code are not
 * detected yet: that needs call resolution on the base revision.
 *
 * Call inside a read action.
 */
class DiffAnnotator(private val project: Project, private val extractor: GraphExtractor) {

    fun annotate(graph: CodeGraph, snap: GitSnapshot): CodeGraph {
        val comparison = Comparison(snap.mode.id, snap.label, snap.base?.take(8), 0, snap.error, pr = snap.pr)
        if (snap.mode == CompareMode.OFF || snap.error != null || snap.root == null) return graph.copy(comparison = comparison)

        val nodes = graph.nodes.associateBy { it.id }
        val diffs = HashMap<String, String>()
        val ghosts = LinkedHashMap<String, GraphNode>()
        // "owner.qualified.Name#method" for every live method, to spot rewrites and moves.
        val liveMethodKeys = HashMap<String, MutableList<String>>()
        for (n in graph.nodes) if (n.kind == Kinds.METHOD && n.parent != null) {
            liveMethodKeys.getOrPut(methodKey(n.parent.removePrefix("cls:"), n.name)) { ArrayList() } += n.id
        }
        val rewrittenKeys = HashSet<String>()
        var files = 0
        // Files whose only changes were outside every declaration (imports, the package line).
        var outside = 0

        val psiManager = PsiManager.getInstance(project)
        val indicator = ProgressManager.getGlobalProgressIndicator() ?: DumbProgressIndicator.INSTANCE

        for (f in snap.files) {
            ProgressManager.checkCanceled()
            if (looksLikeTest(f.path) && looksLikeTest(f.basePath)) continue
            val vf = if (f.status != 'D') LocalFileSystem.getInstance().findFileByPath("${snap.root}/${f.path}") else null
            val psi = vf?.let { psiManager.findFile(it) }
            val decls = vf?.let { extractor.declarations(it.url) }
            // A file that exists but is not on the map (a test, generated code...) is skipped entirely.
            if (vf != null && decls == null) continue
            val current = psi?.text ?: ""
            val base = f.baseText ?: ""
            val fragments = try {
                ComparisonManager.getInstance().compareLines(base, current, ComparisonPolicy.IGNORE_WHITESPACES, indicator)
            } catch (e: DiffTooBigException) {
                continue
            }
            if (fragments.isEmpty()) continue

            // Blank lines added or removed between declarations are not changes worth reviewing.
            val blankCurrent = blankLines(current)
            val blankBase = blankLines(base)
            val addedLines = BitSet()
            val deletedBaseLines = BitSet()
            val deletionPoints = ArrayList<Int>() // current line before which base lines were removed
            for (fr in fragments) {
                addedLines.set(fr.startLine2, fr.endLine2)
                deletedBaseLines.set(fr.startLine1, fr.endLine1)
                val removedText = (fr.startLine1 until fr.endLine1).any { !blankBase.get(it) }
                if (fr.startLine2 == fr.endLine2 && removedText) deletionPoints += fr.startLine2
            }
            addedLines.andNot(blankCurrent)
            deletedBaseLines.andNot(blankBase)
            if (addedLines.isEmpty && deletedBaseLines.isEmpty) continue // only blank lines moved
            files++

            val marksBefore = diffs.size + ghosts.size + rewrittenKeys.size
            if (decls != null) {
                val lines = LineIndex(current)
                val spans = decls.map { Span(it.id, it.kind, lines.line(it.start), lines.line(maxOf(it.start, it.end - 1))) }
                for (s in spans) {
                    val changed = addedLines.count(s.start, s.end)
                    val total = s.end - s.start + 1 - blankCurrent.count(s.start, s.end)
                    val deletedInside = deletionPoints.any { it > s.start && it <= s.end }
                    if (s.kind == Kinds.METHOD) {
                        if (total > 0 && changed == total) diffs[s.id] = "added"
                        else if (changed > 0 || deletedInside) diffs[s.id] = "modified"
                    } else if (total > 0 && changed == total) {
                        diffs[s.id] = "added"
                    } else {
                        // Only changes outside the class's own methods and nested classes count for the class.
                        val inner = BitSet()
                        spans.filter { it !== s && it.start >= s.start && it.end <= s.end }.forEach { inner.set(it.start, it.end + 1) }
                        val own = addedLines.get(s.start, s.end + 1).apply { andNot(inner.get(s.start, s.end + 1)) }
                        val ownDeletion = deletionPoints.any { it > s.start && it <= s.end && !inner.get(it) }
                        if (!own.isEmpty || ownDeletion) diffs[s.id] = "modified"
                    }
                }
            }

            if (f.baseText != null && !deletedBaseLines.isEmpty) {
                val basePath = "${snap.root}/${f.basePath}"
                val baseDecls = LanguageSupport.forPath(basePath)?.baseDeclarations(project, basePath, base).orEmpty()
                // Lines that only close a block ("}", ");", "end") are ignored like blank ones: a diff may pair
                // them with any other such line, so they say nothing about whether the declaration survived.
                val closers = closerLines(base)
                for (b in baseDecls) {
                    val meaningful = BitSet().apply { set(b.startLine, b.endLine + 1); andNot(blankBase); andNot(closers) }
                    val deleted = (meaningful.clone() as BitSet).apply { and(deletedBaseLines) }
                    if (meaningful.isEmpty || deleted.cardinality() != meaningful.cardinality()) continue
                    val pkgId = "pkg:" + b.pkg.ifEmpty { "<default>" } // as Ids.pkg, without loading Java-only classes
                    if (pkgId !in nodes && pkgId !in ghosts) ghosts[pkgId] = GraphNode(pkgId, Kinds.PACKAGE, b.pkg.ifEmpty { "(default)" })
                    if (b.kind == Kinds.CLASS) {
                        val id = "cls:${b.qname}"
                        if (id !in nodes) ghosts.putIfAbsent(id, GraphNode(id, b.classKind, b.name, pkgId, diff = "removed"))
                        continue
                    }
                    val key = methodKey(b.qname, b.name)
                    if (key in liveMethodKeys) {
                        rewrittenKeys += key // deleted here, but a method of that name still exists: moved or rewritten
                        continue
                    }
                    val classId = "cls:${b.qname}"
                    if (classId !in nodes && classId !in ghosts) {
                        ghosts[classId] = GraphNode(classId, Kinds.CLASS, b.qname.substringAfterLast('.'), pkgId, diff = "removed")
                    }
                    var id = "fn:${b.qname}#${b.name}(removed)"
                    var n = 2
                    while (id in ghosts) id = "fn:${b.qname}#${b.name}(removed ${n++})"
                    ghosts[id] = GraphNode(id, Kinds.METHOD, b.name, classId, diff = "removed")
                }
            }
            // Only imports or the package line changed: that changes what the file's classes depend on,
            // so mark its top-level classes modified rather than leave a changed file invisible on the map.
            if (decls != null && diffs.size + ghosts.size + rewrittenKeys.size == marksBefore) {
                val classes = decls.filter { it.kind != Kinds.METHOD }
                val topLevel = classes.filter { c -> classes.none { o -> o !== c && o.start <= c.start && o.end >= c.end } }
                topLevel.forEach { diffs[it.id] = "modified" }
                if (topLevel.isNotEmpty()) outside++
            }
        }

        // A method that reads as entirely new but whose namesake was deleted was moved or rewritten.
        for (key in rewrittenKeys) liveMethodKeys[key]?.forEach { if (diffs[it] == "added") diffs[it] = "modified" }

        val annotated = graph.nodes.map { n -> diffs[n.id]?.let { n.copy(diff = it) } ?: n } + ghosts.values
        val edges = graph.edges.map { e ->
            if (diffs[e.source] == "added" || diffs[e.target] == "added") e.copy(diff = "added") else e
        }
        val counts = diffs.values.groupingBy { it }.eachCount().entries.sortedBy { it.key }.map { "${it.value} ${it.key}" } +
            "${ghosts.values.count { it.diff == "removed" }} removed" + "$outside import-only"
        val summary = "${snap.label} @${comparison.base}: $files files, " + counts.joinToString()
        if (summary != lastSummary) {
            lastSummary = summary
            thisLogger().info("ReviewMap comparison: $summary")
        }
        return graph.copy(nodes = annotated, edges = edges, comparison = comparison.copy(files = files))
    }

    @Volatile
    private var lastSummary = ""

    private data class Span(val id: String, val kind: String, val start: Int, val end: Int)

    private companion object {
        fun methodKey(ownerQName: String, name: String) = "$ownerQName#$name"

        /** Java/Kotlin test folders, and Python test files by pytest's naming rules. */
        fun looksLikeTest(path: String): Boolean {
            val p = "/$path"
            val name = p.substringAfterLast('/')
            return p.contains("/test/") || p.contains("/tests/") ||
                (name.endsWith(".py") && (name.startsWith("test_") || name.endsWith("_test.py") || name == "conftest.py"))
        }

        /** Lines that are empty or whitespace only (0-based). */
        fun blankLines(text: String): BitSet {
            val blank = BitSet()
            text.split('\n').forEachIndexed { i, line -> if (line.isBlank()) blank.set(i) }
            return blank
        }

        private val CLOSER = Regex("""^([})\]];?,?)+$|^end;?$""")

        /** Lines that only close a block, whitespace aside (0-based). */
        fun closerLines(text: String): BitSet {
            val closers = BitSet()
            text.split('\n').forEachIndexed { i, line -> if (CLOSER.matches(line.filterNot(Char::isWhitespace))) closers.set(i) }
            return closers
        }

        /** Set bits in [from, toInclusive]. */
        fun BitSet.count(from: Int, toInclusive: Int) = get(from, toInclusive + 1).cardinality()
    }
}
