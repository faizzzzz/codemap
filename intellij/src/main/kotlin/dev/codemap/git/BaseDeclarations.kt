package dev.codemap.git

import com.intellij.openapi.fileTypes.FileTypeManager
import com.intellij.openapi.project.Project
import com.intellij.psi.PsiClass
import com.intellij.psi.PsiElement
import com.intellij.psi.PsiFileFactory
import com.intellij.psi.PsiJavaFile
import com.intellij.psi.PsiNamedElement
import dev.codemap.model.Kinds

/** A class or method found in a file's base-revision text, with its line span (0-based, inclusive). */
data class BaseDecl(
    val kind: String,
    /** The class's qualified name, or for a method the qualified name of its owner class. */
    val qname: String,
    val name: String,
    val pkg: String,
    val classKind: String,
    val startLine: Int,
    val endLine: Int,
)

/**
 * Lists declarations in old file text by parsing it into a throwaway PSI file. Only syntax is
 * needed (names and line spans), so nothing has to resolve against the project.
 */
object BaseDeclarations {

    fun parse(project: Project, fileName: String, text: String): List<BaseDecl> {
        val fileType = FileTypeManager.getInstance().getFileTypeByFileName(fileName)
        val file = PsiFileFactory.getInstance(project).createFileFromText(fileName, fileType, text)
        val lines = LineIndex(text)
        return if (file is PsiJavaFile) java(file, lines) else kotlin(file, fileName, text, lines)
    }

    private fun java(file: PsiJavaFile, lines: LineIndex): List<BaseDecl> {
        val out = ArrayList<BaseDecl>()
        val pkg = file.packageName
        fun visit(c: PsiClass) {
            val q = c.qualifiedName ?: return
            val kind = when {
                c.isInterface || c.isAnnotationType -> Kinds.INTERFACE
                c.isEnum -> Kinds.ENUM
                else -> Kinds.CLASS
            }
            out += BaseDecl(Kinds.CLASS, q, c.name ?: q, pkg, kind, lines.startLine(c), lines.endLine(c))
            c.methods.forEach { m -> out += BaseDecl(Kinds.METHOD, q, m.name, pkg, "", lines.startLine(m), lines.endLine(m)) }
            c.innerClasses.forEach(::visit)
        }
        file.classes.forEach(::visit)
        return out
    }

    /**
     * Kotlin, read by PSI class name so the plugin needs no compile-time Kotlin dependency.
     * Top-level functions belong to the file facade class (Foo.kt → FooKt), as in the live graph.
     */
    private fun kotlin(file: PsiElement, fileName: String, text: String, lines: LineIndex): List<BaseDecl> {
        val out = ArrayList<BaseDecl>()
        val pkg = PACKAGE.find(text)?.groupValues?.get(1).orEmpty()
        val prefix = if (pkg.isEmpty()) "" else "$pkg."
        val facade = fileName.substringBeforeLast('.').replaceFirstChar { it.uppercaseChar() } + "Kt"

        fun walk(parent: PsiElement, classPath: List<String>, inFunction: Boolean) {
            var child = parent.firstChild
            while (child != null) {
                when (child.javaClass.simpleName) {
                    "KtClass", "KtObjectDeclaration" -> {
                        val anonymous = child.parent?.javaClass?.simpleName == "KtObjectLiteralExpression"
                        val name = (child as? PsiNamedElement)?.name ?: if (!anonymous) "Companion" else null
                        if (name == null || inFunction) {
                            walk(child, classPath, inFunction)
                        } else {
                            val path = classPath + name
                            out += BaseDecl(Kinds.CLASS, prefix + path.joinToString("."), name, pkg, Kinds.CLASS, lines.startLine(child), lines.endLine(child))
                            walk(child, path, false)
                        }
                    }
                    "KtNamedFunction" -> {
                        val name = (child as? PsiNamedElement)?.name
                        if (name != null && !inFunction) {
                            val owner = prefix + (if (classPath.isEmpty()) facade else classPath.joinToString("."))
                            out += BaseDecl(Kinds.METHOD, owner, name, pkg, "", lines.startLine(child), lines.endLine(child))
                        }
                        walk(child, classPath, true)
                    }
                    else -> walk(child, classPath, inFunction)
                }
                child = child.nextSibling
            }
        }
        walk(file, emptyList(), false)
        return out
    }

    private val PACKAGE = Regex("""^\s*package\s+([\w.]+)""", RegexOption.MULTILINE)
}

/** Maps text offsets to 0-based line numbers. */
class LineIndex(text: CharSequence) {
    private val starts: IntArray

    init {
        val list = ArrayList<Int>()
        list += 0
        for (i in text.indices) if (text[i] == '\n') list += i + 1
        starts = list.toIntArray()
    }

    fun line(offset: Int): Int {
        val i = starts.binarySearch(offset)
        return if (i >= 0) i else -i - 2
    }

    fun startLine(e: PsiElement) = line(e.textRange.startOffset)
    fun endLine(e: PsiElement) = line(maxOf(e.textRange.startOffset, e.textRange.endOffset - 1))
}
