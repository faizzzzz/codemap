package dev.codemap.extract

import com.intellij.openapi.extensions.ExtensionPointName
import com.intellij.openapi.project.Project
import com.intellij.openapi.roots.ProjectFileIndex
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.PsiElement
import com.intellij.psi.PsiFile
import dev.codemap.git.BaseDecl
import dev.codemap.model.CallSite
import dev.codemap.model.GraphNode

/**
 * One language's part of the map: which files it reads, how it turns a file into nodes and
 * edges, and how it finds declarations in old file text. Registered under `dev.codemap.language`;
 * a language whose IDE plugin is optional (Python) is registered only when that plugin is installed.
 *
 * Every method is called inside a read action.
 */
interface LanguageSupport {
    /** Cheap check by file name, usually the extension. The file may no longer exist (a deleted file's base revision). */
    fun acceptsName(fileName: String): Boolean

    fun accepts(file: VirtualFile): Boolean = !file.isDirectory && acceptsName(file.name)

    /** Whether the file belongs on the map: project code, not tests or libraries. */
    fun isMapped(file: VirtualFile, index: ProjectFileIndex): Boolean =
        index.isInSourceContent(file) && !index.isInTestSourceContent(file)

    fun extract(file: VirtualFile, psiFile: PsiFile, out: FileGraphBuilder)

    /** The id of the innermost method or class around [element], for "follow caret" and the debugger. */
    fun enclosing(element: PsiElement): String?

    /** Classes and methods in a file's base-revision text. [path] is the file's absolute path at the base revision. */
    fun baseDeclarations(project: Project, path: String, text: String): List<BaseDecl>

    /** A test file, searched for the tests that reach changed code. */
    fun isTest(file: VirtualFile, index: ProjectFileIndex): Boolean = index.isInTestSourceContent(file)

    companion object {
        val EP: ExtensionPointName<LanguageSupport> = ExtensionPointName.create("dev.codemap.language")

        fun forFile(file: VirtualFile): LanguageSupport? = EP.extensionList.firstOrNull { it.accepts(file) }

        fun forPath(path: String): LanguageSupport? {
            val name = path.substringAfterLast('/')
            return EP.extensionList.firstOrNull { it.acceptsName(name) }
        }

        /** [LanguageSupport.enclosing] for whichever language owns the element's file. */
        fun enclosing(element: PsiElement): String? {
            val vf = element.containingFile?.virtualFile ?: return null
            return forFile(vf)?.enclosing(element)
        }
    }
}

/** Collects one file's nodes, edges and declaration spans. */
class FileGraphBuilder(private val fileUrl: String) {
    data class EdgeKey(val kind: String, val source: String, val target: String)

    val nodes = ArrayList<GraphNode>()
    val decls = ArrayList<Decl>()
    val edges = HashMap<EdgeKey, Int>()
    /** Where in this file each edge's calls are made, in source order. */
    val sites = HashMap<EdgeKey, MutableList<CallSite>>()

    fun node(n: GraphNode) {
        nodes += n
    }

    fun decl(id: String, kind: String, start: Int, end: Int) {
        decls += Decl(id, kind, start, end)
    }

    /** [offset] is where in this file the relation occurs (the called name), if it has a place. */
    fun edge(kind: String, source: String, target: String, offset: Int? = null) {
        val key = EdgeKey(kind, source, target)
        edges.merge(key, 1, Int::plus)
        if (offset != null) sites.getOrPut(key) { ArrayList() }.add(CallSite(fileUrl, offset))
    }
}

/**
 * The deepest folder of [path] that still exists, and the rest of the path below it. [path] is a local
 * path, or a URL for other file systems (the tests' in-memory one). Finds where a file deleted since
 * the base revision used to sit in the project.
 */
fun nearestExisting(path: String): Pair<VirtualFile, String>? {
    var dir = path.substringBeforeLast('/', "")
    var tail = path.substringAfterLast('/')
    while (dir.isNotEmpty() && !dir.endsWith(":/") && !dir.endsWith("://")) {
        val vf = if ("://" in dir) com.intellij.openapi.vfs.VirtualFileManager.getInstance().findFileByUrl(dir)
        else com.intellij.openapi.vfs.LocalFileSystem.getInstance().findFileByPath(dir)
        if (vf != null && vf.isDirectory) return vf to tail
        tail = dir.substringAfterLast('/') + "/" + tail
        dir = dir.substringBeforeLast('/', "")
    }
    return null
}

/** [path]'s location below [root] (from [rootOf] for the nearest existing folder), with forward slashes. */
fun relativePath(path: String, rootOf: (VirtualFile) -> VirtualFile?): String? {
    val (dir, tail) = nearestExisting(path) ?: return null
    val root = rootOf(dir) ?: return null
    val head = com.intellij.openapi.vfs.VfsUtilCore.getRelativePath(dir, root, '/') ?: return null
    return if (head.isEmpty()) tail else "$head/$tail"
}
