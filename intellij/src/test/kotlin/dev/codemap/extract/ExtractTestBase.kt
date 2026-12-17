package dev.codemap.extract

import com.intellij.testFramework.fixtures.BasePlatformTestCase
import dev.codemap.git.BaseDecl
import dev.codemap.model.CodeGraph
import dev.codemap.model.GraphEdge

/**
 * Maps a small sample project with the real extractor and checks the result. Each language's test
 * describes the project as files, then asserts the nodes and edges a reviewer would expect.
 */
abstract class ExtractTestBase : BasePlatformTestCase() {

    /** Adds [files] (path → text) to the project's source root and maps the project. */
    protected fun map(vararg files: Pair<String, String>): CodeGraph {
        for ((path, text) in files) myFixture.addFileToProject(path, text.trimIndent())
        return GraphExtractor(project).extract()
    }

    protected fun CodeGraph.ids(kind: String): Set<String> = nodes.filter { it.kind == kind }.map { it.id }.toSet()

    protected fun CodeGraph.edges(kind: String): Set<String> =
        edges.filter { it.kind == kind }.map { "${short(it.source)} -> ${short(it.target)}" }.toSet()

    protected fun CodeGraph.edge(kind: String, from: String, to: String): GraphEdge? =
        edges.firstOrNull { it.kind == kind && short(it.source) == from && short(it.target) == to }

    /** "fn:demo.Order#place()" → "Order#place", "cls:demo.Order" → "Order": enough to read assertions. */
    protected fun short(id: String): String {
        val body = id.substringAfter(':')
        return if ('#' in body) "${body.substringBefore('#').substringAfterLast('.').substringAfterLast(':').substringAfterLast('/')}#${body.substringAfter('#').substringBefore('(')}"
        else body.substringAfterLast('.').substringAfterLast(':').substringAfterLast('/')
    }

    protected fun assertContainsAll(actual: Collection<String>, vararg expected: String) {
        val missing = expected.filter { it !in actual }
        assertTrue("missing $missing in $actual", missing.isEmpty())
    }

    /** Base declarations of [text] as if it were the file at [path] in the project. */
    protected fun base(path: String, text: String): List<BaseDecl> {
        // The light test project's files live in an in-memory file system, so the path is a URL there.
        val root = com.intellij.openapi.roots.ModuleRootManager.getInstance(module).sourceRoots.first()
        val absolute = root.url + "/" + path
        val language = LanguageSupport.forPath(absolute) ?: error("no language for $path")
        return language.baseDeclarations(project, absolute, text.trimIndent())
    }
}
