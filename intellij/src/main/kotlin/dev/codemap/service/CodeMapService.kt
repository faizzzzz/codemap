package dev.codemap.service

import com.intellij.ide.util.PropertiesComponent
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.application.ReadAction
import com.intellij.openapi.components.Service
import com.intellij.openapi.diagnostic.thisLogger
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.roots.ModuleRootEvent
import com.intellij.openapi.roots.ModuleRootListener
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VfsUtil
import com.intellij.openapi.vfs.VirtualFileManager
import com.intellij.openapi.vfs.newvfs.BulkFileListener
import com.intellij.openapi.vfs.newvfs.events.VFileEvent
import com.intellij.psi.util.PsiModificationTracker
import com.intellij.util.Alarm
import com.intellij.util.concurrency.AppExecutorUtil
import dev.codemap.extract.GraphExtractor
import dev.codemap.git.Cli
import dev.codemap.git.CompareMode
import dev.codemap.git.DiffAnnotator
import dev.codemap.git.GitCompare
import dev.codemap.git.GitSnapshot
import dev.codemap.git.PrList
import dev.codemap.git.PullRequests
import dev.codemap.model.CodeGraph
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Owns the project's code graph and keeps it current: any PSI change schedules a debounced
 * rebuild, which re-extracts only the files that changed and marks what differs from the
 * chosen git base (see [CompareMode]).
 */
@Service(Service.Level.PROJECT)
class CodeMapService(private val project: Project) : Disposable {

    /** Read by [CodeActions] for declaration spans. */
    internal val extractor = GraphExtractor(project)
    private val git = GitCompare(project)
    private val annotator = DiffAnnotator(project, extractor)
    private val alarm = Alarm(Alarm.ThreadToUse.POOLED_THREAD, this)
    private val listeners = CopyOnWriteArrayList<(CodeGraph) -> Unit>()
    private val started = AtomicBoolean(false)

    @Volatile
    var graph: CodeGraph? = null
        private set

    /** What the current graph was compared against: base file texts for peek and review comments. */
    @Volatile
    var snapshot: GitSnapshot? = null
        private set

    @Volatile
    var compareMode: CompareMode = CompareMode.of(PropertiesComponent.getInstance(project).getValue(COMPARE_KEY))
        private set

    /** Starts watching the project. Safe to call more than once. */
    fun start() {
        if (!started.compareAndSet(false, true)) return
        val bus = project.messageBus.connect(this)
        bus.subscribe(PsiModificationTracker.TOPIC, PsiModificationTracker.Listener { scheduleRebuild() })
        // Source folders appear or change when a Maven/Gradle import finishes.
        bus.subscribe(ModuleRootListener.TOPIC, object : ModuleRootListener {
            override fun rootsChanged(event: ModuleRootEvent) = scheduleRebuild()
        })
        // Commits, checkouts, resets and fetches touch .git without necessarily changing any source file.
        bus.subscribe(VirtualFileManager.VFS_CHANGES, object : BulkFileListener {
            override fun after(events: List<VFileEvent>) {
                if (compareMode != CompareMode.OFF && events.any { isGitState(it.path) }) scheduleRebuild()
            }
        })
        scheduleRebuild(0)
    }

    /** [listener] is called on a background thread with every new graph, and immediately with the current one. */
    fun addListener(parent: Disposable, listener: (CodeGraph) -> Unit) {
        listeners += listener
        Disposer.register(parent) { listeners -= listener }
        graph?.let(listener)
    }

    /** Throws away the per-file cache (and what GitHub said about the current PR) and rebuilds everything. */
    fun refresh() {
        extractor.clearCache()
        PullRequests.forget()
        scheduleRebuild(0)
    }

    fun setCompareMode(mode: CompareMode) {
        compareMode = mode
        PropertiesComponent.getInstance(project).setValue(COMPARE_KEY, mode.id)
        scheduleRebuild(0)
    }

    /** The git repository containing the project, or null. Blocking. */
    fun repoRoot(): String? {
        val dir = project.basePath ?: return null
        return Cli.run(dir, 15_000, "git", "rev-parse", "--show-toplevel")?.takeIf { it.ok }?.stdout?.trim()
    }

    /** Open pull requests in the project's GitHub repository. Blocking. */
    fun pullRequests(): PrList = repoRoot()?.let(PullRequests::list) ?: PrList(error = "Not a git repository")

    /**
     * Checks out pull request [number] and switches the map to review it. Blocking, off the EDT.
     * Returns an error message, or null on success.
     */
    fun checkoutPullRequest(number: Int): String? {
        val root = repoRoot() ?: return "Not a git repository"
        // Unsaved edits would otherwise be invisible to git's "is the tree clean?" check.
        ApplicationManager.getApplication().invokeAndWait({ FileDocumentManager.getInstance().saveAllDocuments() }, ModalityState.nonModal())
        PullRequests.checkout(root, number)?.let { return it }
        // git changed files behind the IDE's back: have the IDE reread them, which rebuilds the map.
        LocalFileSystem.getInstance().refreshAndFindFileByPath(root)?.let { VfsUtil.markDirtyAndRefresh(true, true, true, it) }
        setCompareMode(CompareMode.PR)
        return null
    }

    private fun scheduleRebuild(delayMs: Int = DEBOUNCE_MS) {
        if (alarm.isDisposed) return
        alarm.cancelAllRequests()
        alarm.addRequest(::rebuild, delayMs)
    }

    /** Runs on the alarm's pooled thread: git first (it blocks, so outside any read action), then PSI. */
    private fun rebuild() {
        val mode = compareMode
        val started = System.nanoTime()
        val snapshot = try {
            git.snapshot(mode)
        } catch (e: Exception) {
            thisLogger().warn("ReviewMap git comparison failed", e)
            GitSnapshot(mode, error = "git failed: ${e.message}")
        }
        val gitMs = (System.nanoTime() - started) / 1_000_000
        val snapshot0 = snapshot
        // How long each part took, for the log: extraction (re-reading changed files) and the comparison.
        var extractMs = 0L
        var annotateMs = 0L
        ReadAction.nonBlocking<CodeGraph> {
            val t0 = System.nanoTime()
            val extracted = extractor.extract()
            val t1 = System.nanoTime()
            annotator.annotate(extracted, snapshot).also {
                extractMs = (t1 - t0) / 1_000_000
                annotateMs = (System.nanoTime() - t1) / 1_000_000
            }
        }
            .inSmartMode(project)          // waits for indexing to finish
            .coalesceBy(this)              // a newer rebuild cancels an older one
            .expireWith(this)
            .submit(AppExecutorUtil.getAppExecutorService())
            .onSuccess { g ->
                val size = g.nodes.groupingBy { it.language ?: it.kind }.eachCount().entries.joinToString { "${it.value} ${it.key}" }
                val summary = "${g.nodes.size} nodes ($size), ${g.edges.size} edges"
                // Logged when the map changes shape, or when building it was slow.
                // Also when many files were read again at once (a branch switch, a pull request checked out).
                if (summary != lastSize || extractMs + annotateMs + gitMs > SLOW_BUILD_MS || extractor.lastReread >= BULK_REREAD) {
                    lastSize = summary
                    val rt = Runtime.getRuntime()
                    val heapMb = (rt.totalMemory() - rt.freeMemory()) / (1024 * 1024)
                    thisLogger().info("ReviewMap map: $summary; git ${gitMs} ms, extract ${extractMs} ms (${extractor.lastReread} files re-read), compare ${annotateMs} ms; IDE heap in use ${heapMb} MB")
                }
                // Development aid: the sandbox sets codemap.dump to a file that receives every map as JSON.
                System.getProperty("codemap.dump")?.let { path ->
                    runCatching { java.io.File(path).writeText(com.google.gson.GsonBuilder().setPrettyPrinting().create().toJson(g)) }
                }
                this.snapshot = snapshot0
                graph = g
                listeners.forEach { it(g) }
            }
    }

    @Volatile
    private var lastSize = ""

    override fun dispose() {}

    private companion object {
        const val DEBOUNCE_MS = 400
        /** A rebuild that read this many files again is logged with its timings. */
        private const val BULK_REREAD = 10

        /** A rebuild slower than this is logged with its timings even when the map did not change. */
        const val SLOW_BUILD_MS = 1000L
        const val COMPARE_KEY = "codemap.compare"

        fun isGitState(path: String): Boolean {
            val i = path.indexOf("/.git/")
            if (i < 0) return false
            val rest = path.substring(i + 6)
            return rest == "HEAD" || rest == "index" || rest == "ORIG_HEAD" || rest == "FETCH_HEAD" || rest.startsWith("refs/")
        }
    }
}
