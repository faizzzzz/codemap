package dev.codemap.ui

import com.google.gson.Gson
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.intellij.ide.BrowserUtil
import com.intellij.ide.ui.LafManagerListener
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ReadAction
import com.intellij.openapi.components.service
import com.intellij.openapi.diagnostic.thisLogger
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.editor.EditorFactory
import com.intellij.openapi.editor.event.CaretEvent
import com.intellij.openapi.editor.event.CaretListener
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.FileEditorManagerEvent
import com.intellij.openapi.fileEditor.FileEditorManagerListener
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.vfs.VirtualFileManager
import com.intellij.psi.PsiDocumentManager
import com.intellij.ui.JBColor
import com.intellij.ui.jcef.JBCefBrowser
import com.intellij.ui.jcef.JBCefBrowserBase
import com.intellij.ui.jcef.JBCefJSQuery
import com.intellij.util.Alarm
import com.intellij.util.concurrency.AppExecutorUtil
import com.intellij.util.ui.UIUtil
import dev.codemap.debug.DebugStack
import dev.codemap.debug.DebugStackSnapshot
import dev.codemap.extract.LanguageSupport
import dev.codemap.git.CompareMode
import dev.codemap.model.CodeGraph
import dev.codemap.service.CodeActions
import dev.codemap.service.CodeMapService
import com.intellij.ide.util.PropertiesComponent
import com.intellij.xdebugger.breakpoints.XBreakpoint
import com.intellij.xdebugger.breakpoints.XBreakpointListener
import org.cef.browser.CefBrowser
import org.cef.browser.CefFrame
import org.cef.CefSettings
import org.cef.handler.CefDisplayHandlerAdapter
import org.cef.handler.CefLoadHandlerAdapter
import java.awt.Color
import javax.swing.JComponent

/**
 * Hosts the shared web UI in JCEF and bridges it to the IDE:
 * graph and caret updates go to the page; navigation and refresh requests come back.
 * The message shapes are defined in webview/src/model.ts.
 */
class CodeMapPanel(private val project: Project) : Disposable {

    private val browser = JBCefBrowser()
    private val toHost = JBCefJSQuery.create(browser as JBCefBrowserBase)
    private val gson = Gson()
    private val service = project.service<CodeMapService>()
    private val caretAlarm = Alarm(Alarm.ThreadToUse.SWING_THREAD, this)

    @Volatile
    private var pageReady = false

    /** The paused debugger's call stack, drawn over the map. */
    private val debugStack = DebugStack(project, this) { stack -> sendStack(stack) }

    /** Peek, refactorings, breakpoints, tests and review comments for the page. */
    private val actions = CodeActions(project)

    // ------------------------------------------------------------ storage: per project (saved views) and per user (settings)

    /** The project's store, or with [user] the IDE-wide one that follows the user to every project. */
    private fun props(user: Boolean) = if (user) PropertiesComponent.getInstance() else PropertiesComponent.getInstance(project)

    private fun readStore(user: Boolean = false): Map<String, String> {
        val raw = props(user).getValue(STORE_KEY) ?: return emptyMap()
        return runCatching { JsonParser.parseString(raw).asJsonObject.entrySet().associate { it.key to it.value.asString } }.getOrDefault(emptyMap())
    }

    private fun writeStore(key: String, value: String?, user: Boolean = false) {
        val all = readStore(user).toMutableMap()
        if (value == null) all.remove(key) else all[key] = value
        props(user).setValue(STORE_KEY, gson.toJson(all))
    }

    // ------------------------------------------------------------ breakpoints and review comments

    private val breakpointAlarm = Alarm(Alarm.ThreadToUse.POOLED_THREAD, this)

    private fun sendBreakpoints() {
        breakpointAlarm.cancelAllRequests()
        breakpointAlarm.addRequest({
            ReadAction.nonBlocking<List<String>> { actions.breakpointNodes() }
                .inSmartMode(project)
                .expireWith(this)
                .submit(AppExecutorUtil.getAppExecutorService())
                .onSuccess { post(mapOf("type" to "breakpoints", "nodeIds" to it)) }
        }, 100)
    }

    /** The PR the comments were last read for, and when: they are re-read at most once a minute. */
    @Volatile
    private var commentsFor: Pair<Int, Long>? = null

    private fun fetchComments(force: Boolean = false) {
        val pr = service.graph?.comparison?.pr
        if (pr == null) {
            if (commentsFor != null) post(mapOf("type" to "comments", "comments" to emptyList<Any>()))
            commentsFor = null
            return
        }
        val last = commentsFor
        if (!force && last != null && last.first == pr.number && System.currentTimeMillis() - last.second < COMMENTS_TTL_MS) return
        commentsFor = pr.number to System.currentTimeMillis()
        val root = service.repoRoot() ?: return
        background {
            val (list, error) = actions.comments(root, pr.number)
            post(mapOf("type" to "comments", "comments" to list, "error" to error))
        }
    }

    val component: JComponent get() = browser.component

    init {
        Disposer.register(this, browser)
        Disposer.register(this, toHost)

        toHost.addHandler { raw ->
            handle(raw)
            null
        }
        // Script errors in the page would otherwise vanish: put them in idea.log.
        browser.jbCefClient.addDisplayHandler(object : CefDisplayHandlerAdapter() {
            override fun onConsoleMessage(
                browser: CefBrowser, level: CefSettings.LogSeverity, message: String, source: String, line: Int,
            ): Boolean {
                if (level == CefSettings.LogSeverity.LOGSEVERITY_ERROR || level == CefSettings.LogSeverity.LOGSEVERITY_WARNING) {
                    thisLogger().warn("ReviewMap page: $message ($source:$line)")
                }
                return false
            }
        }, browser.cefBrowser)
        browser.jbCefClient.addLoadHandler(object : CefLoadHandlerAdapter() {
            override fun onLoadEnd(cefBrowser: CefBrowser, frame: CefFrame, httpStatusCode: Int) {
                if (!frame.isMain) return
                val js = "window.__codemapHostSend = function(m) { ${toHost.inject("m")} };" +
                    "window.dispatchEvent(new Event('codemap-host-ready'));"
                cefBrowser.executeJavaScript(js, cefBrowser.url, 0)
            }
        }, browser.cefBrowser)

        val html = javaClass.getResource("/webview/index.html")?.readText()
            ?: "<html><body>ReviewMap UI was not built. Run <code>gradlew buildWebview</code>.</body></html>"
        browser.loadHTML(html)

        service.addListener(this) { graph -> if (pageReady) sendGraph(graph) }
        service.start()

        ApplicationManager.getApplication().messageBus.connect(this)
            .subscribe(LafManagerListener.TOPIC, LafManagerListener { sendTheme() })
        listenToEditor()
        project.messageBus.connect(this).subscribe(XBreakpointListener.TOPIC, object : XBreakpointListener<XBreakpoint<*>> {
            override fun breakpointAdded(breakpoint: XBreakpoint<*>) = sendBreakpoints()
            override fun breakpointRemoved(breakpoint: XBreakpoint<*>) = sendBreakpoints()
            override fun breakpointChanged(breakpoint: XBreakpoint<*>) = sendBreakpoints()
        })
    }

    // ------------------------------------------------------------ page → IDE

    private fun handle(raw: String) {
        val msg = runCatching { JsonParser.parseString(raw).asJsonObject }.getOrNull() ?: return
        when (msg.str("type")) {
            "ready" -> {
                pageReady = true
                sendTheme()
                service.graph?.let(::sendGraph)
                debugStack.last?.let(::sendStack)
                post(CAPABILITIES)
                post(mapOf("type" to "stored", "data" to readStore(), "user" to readStore(user = true)))
                sendBreakpoints()
            }
            "navigate" -> navigate(
                msg.str("fileUrl") ?: return, msg.get("offset")?.asInt ?: 0, msg.get("line")?.takeIf { it.isJsonPrimitive }?.asInt,
                focus = msg.get("focus")?.takeIf { it.isJsonPrimitive }?.asBoolean ?: true,
            )
            "refresh" -> service.refresh()
            "compare" -> service.setCompareMode(CompareMode.of(msg.str("mode")))
            "listPrs" -> background {
                val list = service.pullRequests()
                post(mapOf("type" to "prs", "prs" to list.prs, "error" to list.error))
            }
            "checkoutPr" -> {
                val number = msg.get("number")?.takeIf { it.isJsonPrimitive }?.asInt ?: return
                background {
                    val error = service.checkoutPullRequest(number)
                    post(mapOf("type" to "notice", "text" to (error ?: "Checked out PR #$number"), "error" to (error != null)))
                }
            }
            "store" -> writeStore(msg.str("key") ?: return, msg.str("value"), user = msg.str("scope") == "user")
            "diff" -> ApplicationManager.getApplication().invokeLater {
                actions.showDiff(msg.str("nodeId") ?: return@invokeLater)?.let { post(mapOf("type" to "notice", "text" to it, "error" to true)) }
            }
            "refactor" -> {
                val action = msg.str("action") ?: return
                val id = msg.str("nodeId") ?: return
                ApplicationManager.getApplication().invokeLater {
                    val error = runCatching { actions.refactor(action, id, msg.str("name")) }
                        .getOrElse { e -> thisLogger().warn("ReviewMap refactoring failed", e); e.message ?: "Refactoring failed" }
                    if (error != null) post(mapOf("type" to "notice", "text" to error, "error" to true))
                }
            }
            "breakpoint" -> ApplicationManager.getApplication().invokeLater {
                actions.toggleBreakpoint(msg.str("nodeId") ?: return@invokeLater)?.let { post(mapOf("type" to "notice", "text" to it, "error" to true)) }
            }
            "debug" -> ApplicationManager.getApplication().invokeLater { actions.debug(msg.str("action") ?: return@invokeLater) }
            "tests" -> ReadAction.nonBlocking<List<Map<String, Any>>> { actions.tests() }
                .inSmartMode(project)
                .expireWith(this)
                .submit(AppExecutorUtil.getAppExecutorService())
                .onSuccess { post(mapOf("type" to "tests", "tests" to it)) }
                .onError { e -> post(mapOf("type" to "tests", "tests" to emptyList<Any>(), "error" to "Finding tests failed: ${e.message}")) }
            "comment" -> {
                val id = msg.str("nodeId") ?: return
                val body = msg.str("body") ?: return
                val pr = service.graph?.comparison?.pr ?: return
                val root = service.repoRoot() ?: return
                background {
                    val error = actions.postComment(root, pr.number, id, body)
                    post(mapOf("type" to "notice", "text" to (error ?: "Comment posted to PR #${pr.number}"), "error" to (error != null)))
                    if (error == null) fetchComments(force = true)
                }
            }
            "log" -> if (msg.str("level") == "info") thisLogger().info("ReviewMap page: ${msg.str("text")}")
                else thisLogger().warn("ReviewMap page error: ${msg.str("text")}")
            "openUrl" ->msg.str("url")?.takeIf { it.startsWith("https://") }?.let(BrowserUtil::browse)
            else -> thisLogger().debug("Unknown ReviewMap message: $raw")
        }
    }

    private fun navigate(fileUrl: String, offset: Int, line: Int? = null, focus: Boolean = true) {
        ApplicationManager.getApplication().invokeLater {
            if (project.isDisposed) return@invokeLater
            val file = VirtualFileManager.getInstance().findFileByUrl(fileUrl) ?: return@invokeLater
            val descriptor = if (line != null) OpenFileDescriptor(project, file, line - 1, 0) else OpenFileDescriptor(project, file, offset)
            // Without focus the editor shows the code while the map keeps the keyboard (a click on a box).
            descriptor.navigate(focus)
        }
    }

    private fun background(task: () -> Unit) = AppExecutorUtil.getAppExecutorService().execute {
        try {
            task()
        } catch (e: Exception) {
            thisLogger().warn("ReviewMap request failed", e)
            post(mapOf("type" to "notice", "text" to "Failed: ${e.message}", "error" to true))
        }
    }

    // ------------------------------------------------------------ IDE → page

    private fun sendGraph(graph: CodeGraph) {
        post(mapOf("type" to "graph", "graph" to graph))
        // Node ids may have changed (an edit, a rename): re-place the breakpoints and comments.
        sendBreakpoints()
        fetchComments()
    }

    private fun sendStack(stack: DebugStackSnapshot?) = post(mapOf("type" to "stack", "stack" to stack))

    private fun sendTheme() = post(
        mapOf(
            "type" to "theme",
            "dark" to !JBColor.isBright(),
            "background" to UIUtil.getPanelBackground().hex(),
            "foreground" to UIUtil.getLabelForeground().hex(),
        )
    )

    private fun post(message: Any) {
        if (!pageReady) return
        val json = gson.toJson(message)
        if (json.length <= CHUNK_CHARS) {
            // JSON is a valid JavaScript literal, so it can be passed straight in.
            run("window.codemap && window.codemap.receive($json);")
            return
        }
        // A big map (tens of MB for a large project) is too much for one call into the browser, which runs
        // in another process: send it in pieces, as JavaScript strings, and parse it once it is all there.
        // Calls run in order, so the pieces arrive in order.
        run("window.__codemapParts = [];")
        var at = 0
        while (at < json.length) {
            var end = minOf(at + CHUNK_CHARS, json.length)
            // Never split a surrogate pair (an emoji in a docstring): each piece must be valid text.
            if (end < json.length && Character.isHighSurrogate(json[end - 1])) end--
            run("window.__codemapParts.push(${gson.toJson(json.substring(at, end))});")
            at = end
        }
        run("(function(){ var m = JSON.parse(window.__codemapParts.join('')); window.__codemapParts = null; window.codemap && window.codemap.receive(m); })();")
    }

    private fun run(js: String) = browser.cefBrowser.executeJavaScript(js, browser.cefBrowser.url, 0)

    // ------------------------------------------------------------ follow caret

    private fun listenToEditor() {
        EditorFactory.getInstance().eventMulticaster.addCaretListener(object : CaretListener {
            override fun caretPositionChanged(event: CaretEvent) {
                if (event.editor.project == project) scheduleFocus(event.editor)
            }
        }, this)
        project.messageBus.connect(this).subscribe(
            FileEditorManagerListener.FILE_EDITOR_MANAGER,
            object : FileEditorManagerListener {
                override fun selectionChanged(event: FileEditorManagerEvent) {
                    FileEditorManager.getInstance(project).selectedTextEditor?.let(::scheduleFocus)
                }
            },
        )
    }

    private fun scheduleFocus(editor: Editor) {
        caretAlarm.cancelAllRequests()
        caretAlarm.addRequest({
            if (editor.isDisposed || !pageReady) return@addRequest
            val document = editor.document
            val offset = editor.caretModel.offset
            ReadAction.nonBlocking<String?> {
                val file = PsiDocumentManager.getInstance(project).getPsiFile(document) ?: return@nonBlocking null
                file.findElementAt(offset)?.let(LanguageSupport::enclosing)
            }
                .inSmartMode(project)
                .coalesceBy(this, "caret")
                .expireWith(this)
                .submit(AppExecutorUtil.getAppExecutorService())
                .onSuccess { id -> if (id != null) post(mapOf("type" to "focus", "nodeId" to id)) }
        }, CARET_DEBOUNCE_MS)
    }

    override fun dispose() {}

    private companion object {
        const val CARET_DEBOUNCE_MS = 250
        /** Messages longer than this go to the page in pieces (see post). */
        const val CHUNK_CHARS = 512 * 1024
        const val STORE_KEY = "codemap.ui.store"
        const val COMMENTS_TTL_MS = 60_000L

        /** What the page may offer: everything the IDE side implements. */
        val CAPABILITIES = mapOf(
            "type" to "capabilities", "refactor" to listOf("rename", "safeDelete"),
            "breakpoints" to true, "debugControls" to true, "comments" to true, "tests" to true, "diff" to true,
        )

        fun Color.hex() = String.format("#%02x%02x%02x", red, green, blue)
        fun JsonObject.str(key: String): String? = get(key)?.takeIf { it.isJsonPrimitive }?.asString
    }
}
