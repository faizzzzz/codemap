package dev.codemap.extract

import dev.codemap.model.Kinds

class JavaExtractTest : ExtractTestBase() {

    private val files = arrayOf(
        "shop/Discount.java" to """
            package shop;
            public interface Discount { double apply(double amount); }
        """,
        "shop/TenPercent.java" to """
            package shop;
            public class TenPercent implements Discount {
                public double apply(double amount) { return amount * 0.9; }
            }
        """,
        "shop/Calculator.java" to """
            package shop;
            public class Calculator {
                private final Discount discount;
                private int calls;
                public Calculator(Discount discount) { this.discount = discount; }
                public double total(double base) {
                    calls++;
                    return round(discount.apply(base));
                }
                static double round(double v) { return Math.round(v * 100) / 100.0; }
            }
        """,
        "shop/Audit.java" to """
            package shop;
            public class Audit {
                public boolean discounted(Object o) { return o instanceof TenPercent; }
                public String name() { return Orders.class.getSimpleName(); }
            }
        """,
        "shop/Orders.java" to """
            package shop;
            public class Orders {
                private final Calculator calc = new Calculator(new TenPercent());
                public double place(double base) { return calc.total(base); }
            }
        """,
    )

    fun testClassesMethodsAndPackages() {
        val g = map(*files)
        assertContainsAll(g.ids(Kinds.PACKAGE), "pkg:shop")
        assertContainsAll(g.ids(Kinds.CLASS), "cls:shop.TenPercent", "cls:shop.Calculator", "cls:shop.Orders")
        assertContainsAll(g.ids(Kinds.INTERFACE), "cls:shop.Discount")
        assertContainsAll(g.ids(Kinds.METHOD), "fn:shop.Calculator#total(double)", "fn:shop.Calculator#round(double)", "fn:shop.Orders#place(double)")
    }

    fun testCallsWithCallSites() {
        val g = map(*files)
        assertContainsAll(g.edges(Kinds.CALLS), "Orders#place -> Calculator#total", "Calculator#total -> Calculator#round", "Calculator#total -> Discount#apply")
        // Calls into the JDK (Math.round) are not on the map.
        assertFalse(g.edges(Kinds.CALLS).any { "Math" in it })
        val site = g.edge(Kinds.CALLS, "Orders#place", "Calculator#total")!!.sites!!.single()
        val text = myFixture.findFileInTempDir("shop/Orders.java")!!.let { String(it.contentsToByteArray()) }
        assertTrue("the call site points at the called name", text.startsWith("total", site.offset))
    }

    fun testInheritanceAndOverrides() {
        val g = map(*files)
        assertContainsAll(g.edges(Kinds.IMPLEMENTS), "TenPercent -> Discount")
        assertContainsAll(g.edges(Kinds.OVERRIDES), "TenPercent#apply -> Discount#apply")
    }

    fun testFieldsReadAndWritten() {
        val g = map(*files)
        assertContainsAll(g.ids(Kinds.FIELD), "fld:shop.Calculator#discount", "fld:shop.Calculator#calls")
        assertContainsAll(g.edges(Kinds.WRITES), "Calculator#Calculator -> Calculator#discount", "Calculator#total -> Calculator#calls")
        assertContainsAll(g.edges(Kinds.READS), "Calculator#total -> Calculator#discount")
    }

    fun testUses() {
        val g = map(*files)
        val uses = g.edges(Kinds.USES)
        // A field's type, a parameter's type, instanceof, a class literal.
        assertContainsAll(uses, "Calculator -> Discount", "Calculator#Calculator -> Discount", "Audit#discounted -> TenPercent", "Audit#name -> Orders")
        assertFalse("a class does not use itself", uses.any { it.substringBefore(" ->").substringBefore('#') == it.substringAfter("-> ") })
    }

    fun testBaseDeclarations() {
        map(*files)
        val decls = base("shop/Calculator.java", """
            package shop;
            public class Calculator {
                double oldTotal(double base) {
                    return base;
                }
            }
        """)
        val method = decls.single { it.kind == Kinds.METHOD }
        assertEquals("shop.Calculator", method.qname)
        assertEquals("oldTotal", method.name)
        assertEquals(2, method.startLine)
        assertEquals(4, method.endLine)
    }
}
