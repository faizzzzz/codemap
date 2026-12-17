package dev.codemap.extract

import com.intellij.openapi.command.WriteCommandAction
import com.intellij.psi.PsiDocumentManager
import java.io.File

/**
 * Timing on a real project, run only on request:
 * `gradlew test --tests *ExtractBenchmarkTest -Dcodemap.benchmark=<folder>`.
 * Copies the folder's source files (up to [MAX_FILES]) into the test project, then times the first
 * map, a rebuild with nothing changed, and a rebuild after editing one file. The last two are what
 * live updates cost while someone types.
 */
class ExtractBenchmarkTest : ExtractTestBase() {

    fun testTimings() {
        val root = System.getProperty("codemap.benchmark")?.let(::File)
        if (root == null || !root.isDirectory) return // not asked for: nothing to measure
        val sources = root.walkTopDown()
            .onEnter { it.name !in SKIP_DIRS }
            .filter { it.isFile && it.extension in EXTENSIONS && it.length() < 400_000 }
            .take(MAX_FILES)
            .toList()
        val copyStarted = System.nanoTime()
        for (f in sources) myFixture.addFileToProject(f.relativeTo(root).invariantSeparatorsPath, f.readText())
        println("benchmark: copied ${sources.size} files in ${ms(copyStarted)} ms")

        val extractor = GraphExtractor(project)
        var t = System.nanoTime()
        val first = extractor.extract()
        println("benchmark: first map ${ms(t)} ms: ${first.nodes.size} nodes, ${first.edges.size} edges")

        t = System.nanoTime()
        extractor.extract()
        println("benchmark: rebuild, nothing changed ${ms(t)} ms")

        val target = sources.first { it.extension == sources.first().extension }
        val psi = myFixture.configureFromTempProjectFile(target.relativeTo(root).invariantSeparatorsPath)
        val doc = PsiDocumentManager.getInstance(project).getDocument(psi)!!
        WriteCommandAction.runWriteCommandAction(project) { doc.insertString(doc.textLength, "\n") }
        PsiDocumentManager.getInstance(project).commitAllDocuments()
        t = System.nanoTime()
        extractor.extract()
        println("benchmark: rebuild after editing one file ${ms(t)} ms")
    }

    private fun ms(start: Long) = (System.nanoTime() - start) / 1_000_000

    private companion object {
        const val MAX_FILES = 4000
        val EXTENSIONS = setOf("py", "java", "kt", "groovy")
        val SKIP_DIRS = setOf(".git", "node_modules", "build", "out", "target", ".gradle", "docs")
    }
}
