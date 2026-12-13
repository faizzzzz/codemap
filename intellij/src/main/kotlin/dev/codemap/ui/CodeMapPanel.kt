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
import dev.codemap.extract.Ids
import dev.codemap.git.CompareMode
import dev.codemap.model.CodeGraph
import dev.codemap.service.CodeMapService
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
                    thisLogger().warn("CodeMap page: $message ($source:$line)")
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
            ?: "<html><body>CodeMap UI was not built. Run <code>gradlew buildWebview</code>.</body></html>"
        browser.loadHTML(html)

        service.addListener(this) { graph -> if (pageReady) sendGraph(graph) }
        service.start()

        ApplicationManager.getApplication().messageBus.connect(this)
            .subscribe(LafManagerListener.TOPIC, LafManagerListener { sendTheme() })
        listenToEditor()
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
            }
            "navigate" -> navigate(msg.str("fileUrl") ?: return, msg.get("offset")?.asInt ?: 0)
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
            "log" -> thisLogger().warn("CodeMap page error: ${msg.str("text")}")
            "openUrl" ->msg.str("url")?.takeIf { it.startsWith("https://") }?.let(BrowserUtil::browse)
            else -> thisLogger().debug("Unknown CodeMap message: $raw")
        }
    }

    private fun navigate(fileUrl: String, offset: Int) {
        ApplicationManager.getApplication().invokeLater {
            if (project.isDisposed) return@invokeLater
            val file = VirtualFileManager.getInstance().findFileByUrl(fileUrl) ?: return@invokeLater
            OpenFileDescriptor(project, file, offset).navigate(true)
        }
    }

    private fun background(task: () -> Unit) = AppExecutorUtil.getAppExecutorService().execute {
        try {
            task()
        } catch (e: Exception) {
            thisLogger().warn("CodeMap request failed", e)
            post(mapOf("type" to "notice", "text" to "Failed: ${e.message}", "error" to true))
        }
    }

    // ------------------------------------------------------------ IDE → page

    private fun sendGraph(graph: CodeGraph) = post(mapOf("type" to "graph", "graph" to graph))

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
        // JSON is a valid JavaScript literal, so it can be passed straight in.
        val js = "window.codemap && window.codemap.receive(${gson.toJson(message)});"
        browser.cefBrowser.executeJavaScript(js, browser.cefBrowser.url, 0)
    }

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
                file.findElementAt(offset)?.let(Ids::enclosing)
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

        fun Color.hex() = String.format("#%02x%02x%02x", red, green, blue)
        fun JsonObject.str(key: String): String? = get(key)?.takeIf { it.isJsonPrimitive }?.asString
    }
}
