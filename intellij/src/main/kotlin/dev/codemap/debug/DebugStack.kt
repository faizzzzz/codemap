package dev.codemap.debug

import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ReadAction
import com.intellij.openapi.diagnostic.thisLogger
import com.intellij.openapi.project.Project
import com.intellij.openapi.roots.ProjectFileIndex
import com.intellij.openapi.util.Disposer
import com.intellij.psi.PsiManager
import com.intellij.ui.ColoredTextContainer
import com.intellij.ui.SimpleTextAttributes
import com.intellij.util.Alarm
import com.intellij.util.concurrency.AppExecutorUtil
import com.intellij.xdebugger.XDebugProcess
import com.intellij.xdebugger.XDebugSession
import com.intellij.xdebugger.XDebugSessionListener
import com.intellij.xdebugger.XDebuggerManager
import com.intellij.xdebugger.XDebuggerManagerListener
import com.intellij.xdebugger.frame.XExecutionStack
import com.intellij.xdebugger.frame.XStackFrame
import dev.codemap.extract.LanguageSupport
import java.util.concurrent.atomic.AtomicInteger
import javax.swing.Icon

/** One frame of the paused thread. [nodeId] is the map's method id, or null for library/JDK code. */
data class StackFrameInfo(
    val label: String,
    val nodeId: String?,
    val fileUrl: String?,
    val offset: Int?,
    val line: Int?,
    /** Local variables and parameters, for the selected frame only (filled in a moment after the stack). */
    val variables: List<VariableInfo>? = null,
)

/** The paused thread's call stack, innermost frame first. [current] is the frame selected in the debugger. */
data class DebugStackSnapshot(
    val thread: String,
    val frames: List<StackFrameInfo>,
    val current: Int,
    val session: String,
)

/**
 * Watches the project's debug sessions and reports the call stack of the paused thread:
 * on every pause, step and frame switch, and null when the program resumes or stops.
 * Resuming for a step and pausing again happen within milliseconds, so reports are
 * debounced to avoid flashing the overlay off and on.
 */
class DebugStack(
    private val project: Project,
    parent: Disposable,
    private val onChange: (DebugStackSnapshot?) -> Unit,
) : Disposable {

    private val alarm = Alarm(Alarm.ThreadToUse.POOLED_THREAD, this)
    private val generation = AtomicInteger()

    @Volatile
    var last: DebugStackSnapshot? = null
        private set

    init {
        Disposer.register(parent, this)
        val manager = XDebuggerManager.getInstance(project)
        project.messageBus.connect(this).subscribe(XDebuggerManager.TOPIC, object : XDebuggerManagerListener {
            override fun processStarted(debugProcess: XDebugProcess) = watch(debugProcess.session)
            override fun currentSessionChanged(previousSession: XDebugSession?, currentSession: XDebugSession?) = schedule()
        })
        manager.debugSessions.forEach(::watch)
        schedule(0)
    }

    private fun watch(session: XDebugSession) {
        session.addSessionListener(object : XDebugSessionListener {
            override fun sessionPaused() = schedule()
            override fun stackFrameChanged() = schedule()
            override fun sessionResumed() = schedule(CLEAR_DELAY_MS)
            override fun sessionStopped() = schedule()
        }, this)
    }

    private fun schedule(delayMs: Int = UPDATE_DELAY_MS) {
        if (alarm.isDisposed) return
        alarm.cancelAllRequests()
        alarm.addRequest(::update, delayMs)
    }

    private fun update() {
        val gen = generation.incrementAndGet()
        val session = XDebuggerManager.getInstance(project).currentSession
        val stack = session?.takeIf { it.isSuspended }?.suspendContext?.activeExecutionStack
        if (session == null || stack == null) return publish(gen, null)

        val current = session.currentStackFrame
        stack.computeStackFrames(0, object : XExecutionStack.XStackFrameContainer {
            private val frames = ArrayList<XStackFrame>()
            private var done = false

            override fun addStackFrames(stackFrames: List<XStackFrame>, last: Boolean) {
                if (done) return
                frames += stackFrames
                if (last || frames.size >= MAX_FRAMES) {
                    done = true
                    resolve(gen, session, stack, frames.take(MAX_FRAMES), current)
                }
            }

            override fun errorOccurred(errorMessage: String) {
                if (done) return
                done = true
                thisLogger().info("ReviewMap could not read the call stack: $errorMessage")
                resolve(gen, session, stack, frames, current)
            }

            override fun isObsolete(): Boolean = gen != generation.get()
        })
    }

    /** Maps each frame's source position to the method around it; PSI work, so in a read action. */
    private fun resolve(gen: Int, session: XDebugSession, stack: XExecutionStack, frames: List<XStackFrame>, current: XStackFrame?) {
        ReadAction.nonBlocking<DebugStackSnapshot> {
            val fileIndex = ProjectFileIndex.getInstance(project)
            val psiManager = PsiManager.getInstance(project)
            val infos = frames.map { frame ->
                val pos = frame.sourcePosition
                val file = pos?.file
                val nodeId = if (file != null && LanguageSupport.forFile(file)?.isMapped(file, fileIndex) == true) {
                    psiManager.findFile(file)?.findElementAt(pos.offset)?.let(LanguageSupport::enclosing)?.takeIf { it.startsWith("fn:") }
                } else null
                StackFrameInfo(presentation(frame), nodeId, file?.url, pos?.offset, pos?.line?.plus(1))
            }
            val currentIndex = current?.let { c -> frames.indexOfFirst { sameFrame(it, c) } }?.takeIf { it >= 0 } ?: 0
            DebugStackSnapshot(threadName(stack.displayName), infos, currentIndex, session.sessionName)
        }
            .inSmartMode(project)
            .expireWith(this)
            .submit(AppExecutorUtil.getAppExecutorService())
            .onSuccess { snapshot ->
                publish(gen, snapshot)
                // Then the selected frame's variables, which the debugger computes asynchronously.
                val frame = frames.getOrNull(snapshot.current) ?: return@onSuccess
                FrameVariables.collect(frame, MAX_VARIABLES, { gen != generation.get() }) { vars ->
                    if (vars.isEmpty()) return@collect
                    publish(gen, snapshot.copy(frames = snapshot.frames.mapIndexed { i, f -> if (i == snapshot.current) f.copy(variables = vars) else f }))
                }
            }
    }

    private fun publish(gen: Int, snapshot: DebugStackSnapshot?) {
        if (gen != generation.get() || snapshot == last) return
        last = snapshot
        onChange(snapshot)
    }

    override fun dispose() {}

    private companion object {
        const val MAX_FRAMES = 200
        const val MAX_VARIABLES = 30
        const val UPDATE_DELAY_MS = 60
        /** A step resumes and pauses again almost at once; only clear if it stays running. */
        const val CLEAR_DELAY_MS = 400

        /**
         * The Java debugger names a thread like `"main"@1 in group "main": RUNNING`, where the state is the
         * thread's JVM state (a thread stopped at a breakpoint still reads RUNNING). Keep just the name.
         */
        fun threadName(display: String): String =
            Regex("^\"([^\"]*)\"").find(display)?.groupValues?.get(1) ?: display.substringBefore(" in group ").trim()

        fun sameFrame(a: XStackFrame, b: XStackFrame): Boolean {
            if (a === b) return true
            val ea = a.equalityObject
            if (ea != null) return ea == b.equalityObject
            val pa = a.sourcePosition
            val pb = b.sourcePosition
            return pa != null && pb != null && pa.file == pb.file && pa.line == pb.line
        }

        /** The frame's text as the debugger's Frames view shows it, e.g. "save:42, OwnerController (org.x)". */
        fun presentation(frame: XStackFrame): String {
            val text = StringBuilder()
            frame.customizePresentation(object : ColoredTextContainer {
                override fun append(fragment: String, attributes: SimpleTextAttributes) {
                    text.append(fragment)
                }
                override fun setIcon(icon: Icon?) {}
            })
            return text.toString().ifBlank { frame.sourcePosition?.let { "${it.file.name}:${it.line + 1}" } ?: "<frame>" }
        }
    }
}
