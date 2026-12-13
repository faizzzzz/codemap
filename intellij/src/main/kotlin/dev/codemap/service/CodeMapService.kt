package dev.codemap.service

import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ReadAction
import com.intellij.openapi.components.Service
import com.intellij.openapi.project.Project
import com.intellij.openapi.roots.ModuleRootEvent
import com.intellij.openapi.roots.ModuleRootListener
import com.intellij.openapi.util.Disposer
import com.intellij.psi.util.PsiModificationTracker
import com.intellij.util.Alarm
import com.intellij.util.concurrency.AppExecutorUtil
import dev.codemap.extract.GraphExtractor
import dev.codemap.model.CodeGraph
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Owns the project's code graph and keeps it current: any PSI change schedules
 * a debounced rebuild, which re-extracts only the files that changed.
 */
@Service(Service.Level.PROJECT)
class CodeMapService(private val project: Project) : Disposable {

    private val extractor = GraphExtractor(project)
    private val alarm = Alarm(Alarm.ThreadToUse.POOLED_THREAD, this)
    private val listeners = CopyOnWriteArrayList<(CodeGraph) -> Unit>()
    private val started = AtomicBoolean(false)

    @Volatile
    var graph: CodeGraph? = null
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
        scheduleRebuild(0)
    }

    /** [listener] is called on a background thread with every new graph, and immediately with the current one. */
    fun addListener(parent: Disposable, listener: (CodeGraph) -> Unit) {
        listeners += listener
        Disposer.register(parent) { listeners -= listener }
        graph?.let(listener)
    }

    /** Throws away the per-file cache and rebuilds everything. */
    fun refresh() {
        extractor.clearCache()
        scheduleRebuild(0)
    }

    private fun scheduleRebuild(delayMs: Int = DEBOUNCE_MS) {
        if (alarm.isDisposed) return
        alarm.cancelAllRequests()
        alarm.addRequest(::rebuild, delayMs)
    }

    private fun rebuild() {
        ReadAction.nonBlocking<CodeGraph> { extractor.extract() }
            .inSmartMode(project)          // waits for indexing to finish
            .coalesceBy(this)              // a newer rebuild cancels an older one
            .expireWith(this)
            .submit(AppExecutorUtil.getAppExecutorService())
            .onSuccess { g ->
                graph = g
                listeners.forEach { it(g) }
            }
    }

    override fun dispose() {}

    private companion object {
        const val DEBOUNCE_MS = 400
    }
}
