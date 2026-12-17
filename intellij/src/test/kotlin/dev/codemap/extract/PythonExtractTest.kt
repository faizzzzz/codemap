package dev.codemap.extract

import dev.codemap.model.Kinds

class PythonExtractTest : ExtractTestBase() {

    private val files = arrayOf(
        "shop/__init__.py" to "",
        "shop/pricing.py" to """
            from abc import ABC, abstractmethod


            class Discount(ABC):
                @abstractmethod
                def apply(self, amount): ...


            class TenPercent(Discount):
                def apply(self, amount):
                    return amount * 0.9


            def round_price(value):
                return round(value, 2)


            class Calculator:
                def __init__(self, discount: Discount):
                    self.discount = discount

                def total(self, base):
                    return round_price(self.discount.apply(base))
        """,
        "shop/orders.py" to """
            from shop.pricing import Calculator, TenPercent


            class Orders:
                def __init__(self):
                    self.calc = Calculator(TenPercent())

                def place(self, base):
                    return self.calc.total(base)
        """,
        "shop/registry.py" to """
            from shop.pricing import Calculator, TenPercent


            class Registry:
                calculator_class = Calculator

                def is_ten(self, d):
                    return isinstance(d, TenPercent)
        """,
        "tests/test_orders.py" to """
            from shop.orders import Orders


            def test_place():
                assert Orders().place(10) == 9
        """,
    )

    fun testModulesClassesAndFunctions() {
        val g = map(*files)
        assertContainsAll(g.ids(Kinds.PACKAGE), "pkg:shop")
        assertContainsAll(g.ids(Kinds.CLASS), "cls:shop.pricing.TenPercent", "cls:shop.pricing.Calculator", "cls:shop.orders.Orders", "cls:shop.pricing")
        // An ABC is an interface on the map.
        assertContainsAll(g.ids(Kinds.INTERFACE), "cls:shop.pricing.Discount")
        assertContainsAll(g.ids(Kinds.METHOD), "fn:shop.pricing.Calculator#total()", "fn:shop.pricing#round_price()", "fn:shop.orders.Orders#place()")
        // Tests are not on the map.
        assertFalse(g.nodes.any { "test_" in it.id })
    }

    fun testCallsThroughSelfAndConstructors() {
        val g = map(*files)
        assertContainsAll(
            g.edges(Kinds.CALLS),
            "Orders#place -> Calculator#total", "Calculator#total -> pricing#round_price", "Calculator#total -> Discount#apply",
            "Orders#__init__ -> Calculator#__init__",
        )
    }

    fun testInheritanceAndFields() {
        val g = map(*files)
        assertContainsAll(g.edges(Kinds.IMPLEMENTS), "TenPercent -> Discount")
        assertContainsAll(g.ids(Kinds.FIELD), "fld:shop.pricing.Calculator#discount", "fld:shop.orders.Orders#calc")
        assertContainsAll(g.edges(Kinds.WRITES), "Calculator#__init__ -> Calculator#discount")
        assertContainsAll(g.edges(Kinds.READS), "Orders#place -> Orders#calc")
    }

    fun testUses() {
        val g = map(*files)
        val uses = g.edges(Kinds.USES)
        // A class kept in a class attribute, an isinstance check, a parameter's type annotation.
        assertContainsAll(uses, "Registry -> Calculator", "Registry#is_ten -> TenPercent", "Calculator#__init__ -> Discount")
        // Creating an object is a call to its constructor, not a use.
        assertFalse(uses.toString(), "Orders#__init__ -> Calculator" in uses)
    }

    fun testBaseDeclarations() {
        map(*files)
        val decls = base("shop/pricing.py", """
            class Calculator:
                def old_total(self, item):
                    return item
        """)
        assertContainsAll(decls.map { "${it.qname}#${it.name}" }, "shop.pricing.Calculator#old_total")
    }
}
