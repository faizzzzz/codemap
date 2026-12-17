package dev.codemap.extract

import com.intellij.openapi.application.WriteAction
import com.intellij.psi.PsiDocumentManager
import com.intellij.psi.PsiManager
import dev.codemap.model.Kinds

/**
 * Switching branches or checking out a pull request changes files on disk behind the editor's back.
 * The map must then re-read only those files, not the whole project, and calls into a changed file
 * must still be right.
 */
class IncrementalTest : ExtractTestBase() {

    private val files = arrayOf(
        "shop/pricing.py" to """
            def round_price(value):
                return round(value, 2)


            class Calculator:
                def total(self, base):
                    return round_price(base * 0.9)
        """,
        "shop/orders.py" to """
            from shop.pricing import Calculator


            class Orders:
                def place(self, base):
                    return Calculator().total(base)
        """,
        "shop/audit.py" to """
            class Audit:
                def log(self, text):
                    return text
        """,
    )

    fun testOnlyChangedFilesAreReadAgain() {
        for ((path, text) in files) myFixture.addFileToProject(path, text.trimIndent())
        val extractor = GraphExtractor(project)
        extractor.extract()
        assertEquals(3, extractor.lastReread)

        extractor.extract()
        assertEquals("nothing changed: nothing read again", 0, extractor.lastReread)

        // As git does it: the file's bytes change on disk, not through an editor.
        val pricing = myFixture.findFileInTempDir("shop/pricing.py")!!
        WriteAction.runAndWait<Throwable> {
            pricing.setBinaryContent("\n\n# moved down\n${files[0].second.trimIndent()}\n    def discount(self):\n        return 0\n".toByteArray())
        }
        PsiDocumentManager.getInstance(project).commitAllDocuments()
        PsiManager.getInstance(project).dropPsiCaches()
        val g = extractor.extract()
        assertEquals("only the changed file is read again", 1, extractor.lastReread)

        // Calls into the changed file still land on the right methods.
        assertContainsAll(g.edges(Kinds.CALLS), "Orders#place -> Calculator#total", "Calculator#total -> pricing#round_price")
        assertContainsAll(g.ids(Kinds.METHOD), "fn:shop.pricing.Calculator#discount()")
    }
}
