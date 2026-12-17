package dev.codemap.extract

import dev.codemap.model.Kinds

class KotlinExtractTest : ExtractTestBase() {

    private val files = arrayOf(
        "shop/Pricing.kt" to """
            package shop

            interface Discount { fun apply(amount: Double): Double }

            class TenPercent : Discount {
                override fun apply(amount: Double): Double = amount * 0.9
            }

            class Calculator(private val discount: Discount) {
                var calls = 0
                fun total(base: Double): Double {
                    calls += 1
                    return round(discount.apply(base))
                }
            }

            fun round(v: Double): Double = v
        """,
        "shop/Orders.kt" to """
            package shop

            class Orders {
                private val calc = Calculator(TenPercent())
                fun place(base: Double): Double = calc.total(base)
            }
        """,
    )

    fun testClassesAndFunctions() {
        val g = map(*files)
        assertContainsAll(g.ids(Kinds.CLASS), "cls:shop.TenPercent", "cls:shop.Calculator", "cls:shop.Orders")
        assertContainsAll(g.ids(Kinds.INTERFACE), "cls:shop.Discount")
        // Top-level functions belong to the file facade class, as the JVM sees them.
        assertContainsAll(g.ids(Kinds.METHOD), "fn:shop.Calculator#total(double)", "fn:shop.Orders#place(double)", "fn:shop.PricingKt#round(double)")
        // Property accessors are generated, not written: they are not on the map.
        assertFalse(g.ids(Kinds.METHOD).any { "getCalls" in it || "setCalls" in it })
    }

    fun testCallsAcrossFilesAndToTopLevelFunctions() {
        val g = map(*files)
        assertContainsAll(g.edges(Kinds.CALLS), "Orders#place -> Calculator#total", "Calculator#total -> PricingKt#round", "Calculator#total -> Discount#apply")
    }

    fun testInheritance() {
        val g = map(*files)
        assertContainsAll(g.edges(Kinds.IMPLEMENTS), "TenPercent -> Discount")
        assertContainsAll(g.edges(Kinds.OVERRIDES), "TenPercent#apply -> Discount#apply")
    }

    fun testBaseDeclarations() {
        map(*files)
        val decls = base("shop/Pricing.kt", """
            package shop

            class Calculator {
                fun oldTotal(): Int = 1
            }

            fun helper() {}
        """)
        assertContainsAll(decls.map { "${it.qname}#${it.name}" }, "shop.Calculator#oldTotal", "shop.PricingKt#helper")
    }
}
