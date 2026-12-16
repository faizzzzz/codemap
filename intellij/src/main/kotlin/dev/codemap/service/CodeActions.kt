package dev.codemap.service

import com.google.gson.JsonParser
import com.intellij.diff.DiffContentFactory
import com.intellij.diff.DiffManager
import com.intellij.diff.requests.SimpleDiffRequest
import com.intellij.diff.util.DiffUserDataKeys
import com.intellij.diff.util.Side
import com.intellij.openapi.fileTypes.FileTypeManager
import com.intellij.openapi.actionSystem.impl.SimpleDataContext
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ReadAction
import com.intellij.openapi.application.WriteAction
import com.intellij.openapi.command.WriteCommandAction
import com.intellij.openapi.components.service
import com.intellij.openapi.diagnostic.thisLogger
import com.intellij.openapi.editor.Document
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.module.Module
import com.intellij.openapi.project.Project
import com.intellij.openapi.roots.ProjectFileIndex
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.openapi.vfs.VirtualFileManager
import com.intellij.psi.PsiDocumentManager
import com.intellij.psi.PsiElement
import com.intellij.psi.PsiManager
import com.intellij.psi.PsiNameIdentifierOwner
import com.intellij.psi.codeStyle.CodeStyleManager
import com.intellij.psi.search.GlobalSearchScope
import com.intellij.psi.search.searches.ReferencesSearch
import com.intellij.psi.util.PsiTreeUtil
import com.intellij.refactoring.RefactoringFactory
import com.intellij.refactoring.move.MoveHandler
import com.intellij.refactoring.safeDelete.SafeDeleteHandler
import com.intellij.xdebugger.XDebuggerManager
import com.intellij.xdebugger.XDebuggerUtil
import com.intellij.xdebugger.breakpoints.XLineBreakpoint
import dev.codemap.extract.LanguageSupport
import dev.codemap.git.Cli
import dev.codemap.model.GraphNode
import dev.codemap.model.Kinds

/**
 * What the map can do with the code beyond showing it: peek at a method (and its diff), run IDE
 * refactorings, set breakpoints, drive the debugger, find the tests that reach changes, and read
 * and write pull request review comments. Message shapes are in webview/src/model.ts.
 */
class CodeActions(private val project: Project) {

    private val service = project.service<CodeMapService>()

    // ------------------------------------------------------------ looking up a node's code

    private fun node(id: String): GraphNode? = service.graph?.nodes?.firstOrNull { it.id == id }

    private fun fileOf(n: GraphNode): VirtualFile? = n.fileUrl?.let { VirtualFileManager.getInstance().findFileByUrl(it) }

    /** The declaration (method or class) a node stands for. Call in a read action. */
    fun element(id: String): PsiElement? {
        val n = node(id) ?: return null
        val vf = fileOf(n) ?: return null
        val leaf = PsiManager.getInstance(project).findFile(vf)?.findElementAt(n.offset ?: return null) ?: return null
        return PsiTreeUtil.getParentOfType(leaf, PsiNameIdentifierOwner::class.java, false)
    }

    private fun document(vf: VirtualFile): Document? = FileDocumentManager.getInstance().getDocument(vf)

    // ------------------------------------------------------------ show diff

    /**
     * Opens the IDE's diff viewer for a changed box: its file at the base revision against now, scrolled
     * to the box (for a removed method, to where it was). Call on the EDT.
     */
    fun showDiff(id: String): String? {
        val n = node(id) ?: return "Not on the map any more."
        val snap = service.snapshot
        val root = snap?.root ?: return "Not comparing: set Compare first."
        val vf = fileOf(n)
        val rel = vf?.path?.removePrefix("$root/")
        // The changed file holding the box: its own file, or for a removed method the file that had it.
        val owner = n.parent?.removePrefix("cls:")
        var file = snap.files.firstOrNull { it.path == rel }
        var baseLine: Int? = null
        for (f in if (file != null) listOf(file) else snap.files) {
            val text = f.baseText ?: continue
            val path = "$root/${f.basePath}"
            val match = LanguageSupport.forPath(path)?.baseDeclarations(project, path, text)
                ?.firstOrNull { (it.kind == Kinds.METHOD && it.qname == owner && it.name == n.name) || (it.kind != Kinds.METHOD && "cls:${it.qname}" == id) }
            if (match != null) { file = f; baseLine = match.startLine; break }
        }
        if (file == null) return if (vf != null) { OpenFileDescriptor(project, vf, n.offset ?: 0).navigate(true); null } else "No diff for it."
        val factory = DiffContentFactory.getInstance()
        val fileType = FileTypeManager.getInstance().getFileTypeByFileName(file.basePath.substringAfterLast('/'))
        val before = factory.create(project, file.baseText ?: "", fileType)
        val after = vf?.let { factory.create(project, it) } ?: factory.create(project, "", fileType)
        val request = SimpleDiffRequest("${n.name} · ${snap.label}", before, after, "Base ${snap.base?.take(8) ?: ""}", "Now")
        val doc = vf?.let(::document)
        val nowLine = if (doc != null && n.offset != null && vf.isValid) doc.getLineNumber(n.offset.coerceIn(0, doc.textLength)) else null
        val scroll = if (nowLine != null && n.diff != "removed") com.intellij.openapi.util.Pair.create(Side.RIGHT, nowLine) else com.intellij.openapi.util.Pair.create(Side.LEFT, baseLine ?: 0)
        request.putUserData(DiffUserDataKeys.SCROLL_TO_LINE, scroll)
        DiffManager.getInstance().showDiff(project, request)
        return null
    }

    // ------------------------------------------------------------ refactoring

    /** Runs a refactoring through the IDE's own dialogs and processors. Call on the EDT. */
    fun refactor(action: String, id: String, name: String?, targetId: String?): String? {
        val element = element(id) ?: return "Cannot find that code any more."
        when (action) {
            "rename" -> {
                if (name.isNullOrBlank()) return null
                RefactoringFactory.getInstance(project).createRename(element, name, false, false).run()
            }
            "move" -> {
                val target = targetId?.let(::element) ?: return "Cannot find the target class any more."
                // The IDE moves a static method to any class, but an instance method only to a class it holds
                // a reference to (a parameter or a field); Python has no move between classes at all.
                if (!MoveHandler.canMove(arrayOf(element), target)) {
                    val what = node(id)?.name ?: "it"
                    val where = node(targetId)?.name ?: "that class"
                    val why = if (element.language.id == "Python") "moving methods between classes is not supported for Python."
                    else "an instance method can only move to a class it holds a reference to (a parameter or a field)."
                    return "IntelliJ cannot move $what() to $where: $why"
                }
                MoveHandler.doMove(project, arrayOf(element), target, SimpleDataContext.getProjectContext(project), null)
            }
            "safeDelete" -> SafeDeleteHandler.invoke(project, arrayOf(element), true)
            "addMethod" -> return addMethod(element, name ?: return null)
            else -> return "Unknown refactoring: $action"
        }
        return null
    }

    private fun addMethod(cls: PsiElement, name: String): String? {
        val file = cls.containingFile ?: return "Cannot find the class's file."
        val language = file.virtualFile?.let(LanguageSupport::forFile) ?: return "This language cannot add methods yet."
        val (offset, text) = language.newMethod(cls, name) ?: return "Cannot add a method to this kind of class."
        val doc = PsiDocumentManager.getInstance(project).getDocument(file) ?: return "Cannot edit ${file.name}."
        var caret = offset
        WriteCommandAction.runWriteCommandAction(project, "Add Method $name", null, {
            doc.insertString(offset, text)
            PsiDocumentManager.getInstance(project).commitDocument(doc)
            CodeStyleManager.getInstance(project).reformatText(file, offset, offset + text.length)
            PsiDocumentManager.getInstance(project).commitDocument(doc)
            caret = doc.text.indexOf(name, offset).takeIf { it >= 0 } ?: offset
        }, file)
        OpenFileDescriptor(project, file.virtualFile, caret).navigate(true)
        return null
    }

    // ------------------------------------------------------------ breakpoints and the debugger

    /** Removes the breakpoints inside a method, or adds one on its first line of code. Call on the EDT. */
    fun toggleBreakpoint(id: String): String? {
        val element = element(id) ?: return "Cannot find that code any more."
        val vf = element.containingFile?.virtualFile ?: return null
        val doc = document(vf) ?: return null
        val first = doc.getLineNumber(element.textRange.startOffset)
        val last = doc.getLineNumber(element.textRange.endOffset)
        val manager = XDebuggerManager.getInstance(project).breakpointManager
        val inside = manager.allBreakpoints.filterIsInstance<XLineBreakpoint<*>>()
            .filter { it.fileUrl == vf.url && it.line in first..last }
        if (inside.isNotEmpty()) {
            WriteAction.run<RuntimeException> { inside.forEach(manager::removeBreakpoint) }
            return null
        }
        val util = XDebuggerUtil.getInstance()
        val nameLine = doc.getLineNumber((element as? PsiNameIdentifierOwner)?.nameIdentifier?.textOffset ?: element.textOffset)
        val line = (nameLine + 1..minOf(last, nameLine + 4)).firstOrNull { util.canPutBreakpointAt(project, vf, it) }
            ?: nameLine.takeIf { util.canPutBreakpointAt(project, vf, it) }
            ?: return "No line in it can hold a breakpoint."
        util.toggleLineBreakpoint(project, vf, line)
        return null
    }

    /** The methods that hold a line breakpoint. Call in a read action. */
    fun breakpointNodes(): List<String> {
        val manager = XDebuggerManager.getInstance(project).breakpointManager
        val psi = PsiManager.getInstance(project)
        return manager.allBreakpoints.filterIsInstance<XLineBreakpoint<*>>().mapNotNull { bp ->
            val vf = VirtualFileManager.getInstance().findFileByUrl(bp.fileUrl) ?: return@mapNotNull null
            val doc = document(vf) ?: return@mapNotNull null
            if (bp.line !in 0 until doc.lineCount) return@mapNotNull null
            val start = doc.getLineStartOffset(bp.line)
            val text = doc.charsSequence
            var at = start
            while (at < doc.getLineEndOffset(bp.line) && text[at].isWhitespace()) at++
            psi.findFile(vf)?.findElementAt(at)?.let(LanguageSupport::enclosing)?.takeIf { it.startsWith("fn:") }
        }.distinct()
    }

    /** Resume or step the paused debugger. Call on the EDT. */
    fun debug(action: String) {
        val session = XDebuggerManager.getInstance(project).currentSession ?: return
        when (action) {
            "resume" -> session.resume()
            "stepOver" -> session.stepOver(false)
            "stepInto" -> session.stepInto()
            "stepOut" -> session.stepOut()
        }
    }

    // ------------------------------------------------------------ tests that reach the changes

    /**
     * The tests that call a changed method, directly or through the methods that call it, as the
     * page's TestRef list. Call in a read action (it searches references, which can take a while).
     */
    fun tests(): List<Map<String, Any>> {
        val graph = service.graph ?: return emptyList()
        val changed = graph.nodes.filter { it.kind == Kinds.METHOD && (it.diff == "added" || it.diff == "modified") }.map { it.id }
        // Who leads to each changed method: the method itself and everything up the call stack from it.
        val callers = HashMap<String, MutableSet<String>>()
        for (e in graph.edges) if (e.kind == Kinds.CALLS || e.kind == Kinds.OVERRIDES) {
            val (from, to) = if (e.kind == Kinds.CALLS) e.source to e.target else e.target to e.source
            callers.getOrPut(to) { HashSet() } += from
        }
        val leadsTo = LinkedHashMap<String, MutableSet<String>>()
        for (c in changed) {
            val queue = ArrayDeque(listOf(c))
            val seen = hashSetOf(c)
            while (queue.isNotEmpty() && seen.size < MAX_CALLERS) {
                val m = queue.removeFirst()
                leadsTo.getOrPut(m) { LinkedHashSet() } += c
                callers[m]?.forEach { if (seen.add(it)) queue += it }
            }
        }
        val index = ProjectFileIndex.getInstance(project)
        val testScope = object : GlobalSearchScope(project) {
            override fun contains(file: VirtualFile) = LanguageSupport.forFile(file)?.isTest(file, index) == true
            override fun isSearchInModuleContent(aModule: Module) = true
            override fun isSearchInLibraries() = false
        }
        val found = LinkedHashMap<String, MutableMap<String, Any>>()
        for ((method, reaches) in leadsTo) {
            val element = element(method) ?: continue
            for (ref in ReferencesSearch.search(element, testScope).findAll()) {
                val at = ref.element
                val vf = at.containingFile?.virtualFile ?: continue
                val testId = LanguageSupport.forFile(vf)?.enclosing(at) ?: "file:${vf.path}"
                val entry = found.getOrPut(testId) {
                    mutableMapOf("name" to testName(testId, vf), "fileUrl" to vf.url, "offset" to at.textOffset, "reaches" to LinkedHashSet<String>())
                }
                @Suppress("UNCHECKED_CAST")
                (entry["reaches"] as MutableSet<String>) += reaches
            }
        }
        return found.values.sortedBy { it["name"] as String }.map { it + ("reaches" to (it["reaches"] as Set<*>).toList()) }
    }

    private fun testName(id: String, vf: VirtualFile): String {
        if (!id.startsWith("fn:")) return vf.name
        val owner = id.substringAfter("fn:").substringBefore('#').substringAfterLast('.')
        return "$owner.${id.substringAfter('#').substringBefore('(')}"
    }

    // ------------------------------------------------------------ pull request review comments

    /** Review comments of pull request [number], each placed on the declaration around its line. Blocking. */
    fun comments(root: String, number: Int): Pair<List<Map<String, Any?>>, String?> {
        val r = Cli.run(root, GH_TIMEOUT_MS, "gh", "api", "repos/{owner}/{repo}/pulls/$number/comments", "--paginate")
            ?: return emptyList<Map<String, Any?>>() to "Install the GitHub CLI (gh) to see review comments"
        if (!r.ok) return emptyList<Map<String, Any?>>() to "Review comments: gh ${r.message}"
        // --paginate prints one JSON array per page, back to back: read them one after another.
        val list = runCatching {
            val reader = com.google.gson.stream.JsonReader(java.io.StringReader(r.stdout)).apply { isLenient = true }
            val all = com.google.gson.JsonArray()
            while (reader.peek() != com.google.gson.stream.JsonToken.END_DOCUMENT) all.addAll(JsonParser.parseReader(reader).asJsonArray)
            all
        }.getOrNull()
            ?: return emptyList<Map<String, Any?>>() to "Review comments: gh returned something unexpected"
        val out = list.map { it.asJsonObject }.map { c ->
            fun str(k: String) = c.get(k)?.takeIf { it.isJsonPrimitive }?.asString
            fun int(k: String) = c.get(k)?.takeIf { it.isJsonPrimitive }?.asInt
            val path = str("path") ?: ""
            val line = int("line") ?: int("original_line")
            mapOf(
                "id" to (int("id") ?: 0), "path" to path, "line" to line, "body" to (str("body") ?: ""),
                "author" to c.getAsJsonObject("user")?.get("login")?.asString, "url" to str("html_url"),
                "replyTo" to int("in_reply_to_id"), "nodeId" to ReadAction.compute<String?, RuntimeException> { nodeAt(root, path, line) },
            )
        }
        return out to null
    }

    /** The innermost mapped declaration at [line] (1-based) of the repository file [path]. */
    private fun nodeAt(root: String, path: String, line: Int?): String? {
        val vf = LocalFileSystem.getInstance().findFileByPath("$root/$path") ?: return null
        val decls = service.extractor.declarations(vf.url) ?: return null
        if (line == null) return decls.filter { it.kind != Kinds.METHOD }.minByOrNull { it.start }?.id
        val doc = document(vf) ?: return null
        if (line - 1 !in 0 until doc.lineCount) return null
        val offset = doc.getLineStartOffset(line - 1)
        val lineEnd = doc.getLineEndOffset(line - 1)
        return decls.filter { it.start <= lineEnd && it.end >= offset }.minByOrNull { it.end - it.start }?.id
    }

    /**
     * Posts a review comment on the first line of a declaration. GitHub only takes line comments on
     * lines in the diff, so for unchanged code it falls back to a comment on the file. Blocking.
     */
    fun postComment(root: String, number: Int, id: String, body: String): String? {
        val (path, line, name) = ReadAction.compute<Triple<String, Int, String>?, RuntimeException> {
            val n = node(id) ?: return@compute null
            val vf = fileOf(n) ?: return@compute null
            val decl = service.extractor.declarations(vf.url)?.firstOrNull { it.id == id }
            val doc = document(vf) ?: return@compute null
            Triple(vf.path.removePrefix("$root/"), doc.getLineNumber(decl?.start ?: (n.offset ?: 0)) + 1, n.name)
        } ?: return "Cannot find that code any more."
        val head = Cli.run(root, GH_TIMEOUT_MS, "git", "rev-parse", "HEAD")?.takeIf { it.ok }?.stdout?.trim() ?: return "git rev-parse HEAD failed"
        val endpoint = "repos/{owner}/{repo}/pulls/$number/comments"
        val onLine = Cli.run(root, GH_TIMEOUT_MS, "gh", "api", "-X", "POST", endpoint, "-f", "body=$body", "-f", "commit_id=$head",
            "-f", "path=$path", "-F", "line=$line", "-f", "side=RIGHT") ?: return "Install the GitHub CLI (gh) to comment"
        if (onLine.ok) return null
        val onFile = Cli.run(root, GH_TIMEOUT_MS, "gh", "api", "-X", "POST", endpoint, "-f", "body=**`$name`**: $body", "-f", "commit_id=$head",
            "-f", "path=$path", "-f", "subject_type=file") ?: return "Install the GitHub CLI (gh) to comment"
        if (!onFile.ok) thisLogger().info("CodeMap comment on $path:$line failed: ${onLine.message}; on the file: ${onFile.message}")
        return if (onFile.ok) null else "GitHub refused the comment: ${onFile.message}"
    }

    private companion object {
        const val GH_TIMEOUT_MS = 20_000
        /** Callers followed up from each changed method when looking for tests. */
        const val MAX_CALLERS = 300
    }
}

