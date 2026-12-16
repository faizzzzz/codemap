package dev.codemap.extract

import com.intellij.psi.PsiClass
import com.intellij.psi.PsiElement
import com.intellij.psi.PsiFile
import com.intellij.psi.PsiMethod
import com.intellij.psi.util.TypeConversionUtil
import org.jetbrains.uast.UClass
import org.jetbrains.uast.UMethod
import org.jetbrains.uast.toUElement

/**
 * Stable, language-neutral node ids. They are built from the Java view of a
 * declaration, so a Kotlin call site and the Java/Kotlin declaration it
 * resolves to produce the same id.
 */
object Ids {
    fun pkg(name: String) = "pkg:" + name.ifEmpty { "<default>" }

    fun cls(psi: PsiClass): String? = psi.qualifiedName?.let { "cls:$it" }

    fun field(f: com.intellij.psi.PsiField): String? = f.containingClass?.qualifiedName?.let { "fld:$it#${f.name}" }

    fun method(m: PsiMethod): String? {
        val owner = m.containingClass?.qualifiedName ?: return null
        val params = m.parameterList.parameters.joinToString(",") {
            TypeConversionUtil.erasure(it.type).canonicalText
        }
        return "fn:$owner#${m.name}($params)"
    }

    /** The id of the innermost method or class around [element], for "follow caret". */
    fun enclosing(element: PsiElement): String? {
        var e: PsiElement? = element
        while (e != null && e !is PsiFile) {
            when (val u = e.toUElement()) {
                is UMethod -> method(u.javaPsi)?.let { return it }
                is UClass -> cls(u.javaPsi)?.let { return it }
                else -> {}
            }
            e = e.parent
        }
        return null
    }
}
