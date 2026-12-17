package dev.codemap.extract

import dev.codemap.model.Kinds

/**
 * The general extractor, which maps every language without a dedicated one (JavaScript, TypeScript,
 * Go, PHP, Ruby, Rust...). Groovy stands in for them here: IntelliJ Community bundles it, and nothing
 * else in CodeMap knows it. The same extractor is also run on Java, where the dedicated one shows
 * what the answer should be.
 */
class GenericExtractTest : ExtractTestBase() {

    private val groovy = arrayOf(
        "shop/Pricing.groovy" to """
            package shop

            class Calculator {
                double total(double base) {
                    return round(base * 0.9)
                }

                double round(double v) {
                    return v
                }
            }
        """,
        "shop/Audit.groovy" to """
            package shop

            class Audit {
                boolean check(Object o) {
                    return o instanceof Calculator
                }
            }
        """,
        "shop/Orders.groovy" to """
            package shop

            class Orders {
                Calculator calc = new Calculator()

                double place(double base) {
                    return calc.total(base)
                }
            }
        """,
    )

    fun testGroovyClassesAndFunctions() {
        val g = map(*groovy)
        assertContainsAll(g.ids(Kinds.PACKAGE), "pkg:shop")
        assertContainsAll(g.ids(Kinds.CLASS), "cls:shop/Pricing.groovy:Calculator", "cls:shop/Orders.groovy:Orders")
        assertContainsAll(g.ids(Kinds.METHOD), "fn:shop/Pricing.groovy:Calculator#total()", "fn:shop/Orders.groovy:Orders#place()")
        assertTrue(g.nodes.filter { it.kind == Kinds.METHOD }.all { it.language == "Groovy" })
    }

    fun testGroovyCallsAcrossFiles() {
        val g = map(*groovy)
        assertContainsAll(g.edges(Kinds.CALLS), "Orders#place -> Calculator#total", "Calculator#total -> Calculator#round")
        val site = g.edge(Kinds.CALLS, "Orders#place", "Calculator#total")!!.sites!!.single()
        val text = myFixture.findFileInTempDir("shop/Orders.groovy")!!.let { String(it.contentsToByteArray()) }
        assertTrue("the call site points at the called name", text.startsWith("total", site.offset))
    }

    fun testGroovyCaretAndBaseDeclarations() {
        map(*groovy)
        val psi = myFixture.configureFromTempProjectFile("shop/Pricing.groovy")
        val inRound = psi.findElementAt(psi.text.indexOf("return v"))!!
        assertEquals("fn:shop/Pricing.groovy:Calculator#round()", LanguageSupport.enclosing(inRound))
        val decls = base("shop/Pricing.groovy", """
            package shop

            class Calculator {
                double oldTotal(double base) { base }
            }
        """)
        assertContainsAll(decls.map { "${it.qname}#${it.name}" }, "shop/Pricing.groovy:Calculator#oldTotal")
    }

    /** The general extractor on a language the dedicated one also reads: same classes, methods and calls. */
    fun testGroovyUses() {
        val g = map(*groovy)
        assertContainsAll(g.edges(Kinds.USES), "Audit#check -> Calculator")
        // Calls stay calls.
        assertContainsAll(g.edges(Kinds.CALLS), "Orders#place -> Calculator#total")
    }

    fun testAgreesWithTheJavaExtractor() {
        myFixture.addFileToProject("shop/Calc.java", """
            package shop;
            public class Calc {
                public int total(int base) { return round(base); }
                int round(int v) { return v; }
            }
        """.trimIndent())
        myFixture.addFileToProject("shop/Orders.java", """
            package shop;
            public class Orders {
                private final Calc calc = new Calc();
                public int place(int base) { return calc.total(base); }
            }
        """.trimIndent())
        val generic = GenericSupport()
        val out = FileGraphBuilder("x")
        for (path in listOf("shop/Calc.java", "shop/Orders.java")) {
            val vf = myFixture.findFileInTempDir(path)!!
            generic.extract(vf, psiManager.findFile(vf)!!, out)
        }
        val methods = out.nodes.filter { it.kind == Kinds.METHOD }.map { short(it.id) }.toSet()
        assertContainsAll(methods, "Calc#total", "Calc#round", "Orders#place")
        val calls = out.edges.keys.filter { it.kind == Kinds.CALLS }.map { "${short(it.source)} -> ${short(it.target)}" }
        assertContainsAll(calls, "Orders#place -> Calc#total", "Calc#total -> Calc#round")
    }

    fun testOnlyCodeIsMapped() {
        val g = map(
            *groovy,
            "config/settings.json" to """{ "a": 1 }""",
            "docs/readme.md" to "# Readme",
            "shop/build.gradle" to "task hello { doLast { println 'hi' } }",
        )
        assertFalse(g.nodes.any { "settings" in it.id || "readme" in it.id || "build.gradle" in it.id })
    }
}
