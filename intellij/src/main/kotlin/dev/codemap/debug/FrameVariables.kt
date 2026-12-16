package dev.codemap.debug

import com.intellij.openapi.editor.colors.TextAttributesKey
import com.intellij.util.concurrency.AppExecutorUtil
import com.intellij.xdebugger.frame.XCompositeNode
import com.intellij.xdebugger.frame.XDebuggerTreeNodeHyperlink
import com.intellij.xdebugger.frame.XFullValueEvaluator
import com.intellij.xdebugger.frame.XStackFrame
import com.intellij.xdebugger.frame.XValueChildrenList
import com.intellij.xdebugger.frame.XValueNode
import com.intellij.xdebugger.frame.XValuePlace
import com.intellij.xdebugger.frame.presentation.XValuePresentation
import com.intellij.ui.SimpleTextAttributes
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.swing.Icon

/** A variable in a paused frame, as the debugger's Variables view shows it. */
data class VariableInfo(val name: String, val value: String, val type: String? = null)

/**
 * Reads a frame's variables through the debugger's own tree API, which answers asynchronously and
 * per value. [done] is called once: when every value has a presentation, or after [TIMEOUT_MS] with
 * what arrived by then (a value whose presentation never comes shows as "…").
 */
object FrameVariables {
    private const val TIMEOUT_MS = 1500L
    private const val MAX_VALUE_LENGTH = 120

    fun collect(frame: XStackFrame, limit: Int, isObsolete: () -> Boolean, done: (List<VariableInfo>) -> Unit) {
        val names = ArrayList<String>()
        val values = HashMap<Int, VariableInfo>()
        val finished = AtomicBoolean(false)
        var pending = 0
        var listed = false

        fun finish() {
            if (!finished.compareAndSet(false, true)) return
            val out = synchronized(values) { names.indices.map { values[it] ?: VariableInfo(names[it], "…") } }
            done(out)
        }

        fun maybeFinish() = synchronized(values) { if (listed && pending == 0) finish() }

        AppExecutorUtil.getAppScheduledExecutorService().schedule({ finish() }, TIMEOUT_MS, TimeUnit.MILLISECONDS)

        frame.computeChildren(object : XCompositeNode {
            override fun addChildren(children: XValueChildrenList, last: Boolean) {
                synchronized(values) {
                    for (i in 0 until children.size()) {
                        if (names.size >= limit) break
                        val index = names.size
                        names += children.getName(i)
                        pending++
                        children.getValue(i).computePresentation(object : XValueNode {
                            override fun setPresentation(icon: Icon?, type: String?, value: String, hasChildren: Boolean) =
                                record(index, value, type)

                            override fun setPresentation(icon: Icon?, presentation: XValuePresentation, hasChildren: Boolean) =
                                record(index, render(presentation), presentation.type)

                            override fun setFullValueEvaluator(fullValueEvaluator: XFullValueEvaluator) {}
                            override fun isObsolete() = finished.get() || isObsolete()
                        }, XValuePlace.TREE)
                    }
                    if (last || names.size >= limit) listed = true
                }
                maybeFinish()
            }

            fun record(index: Int, value: String, type: String?) {
                synchronized(values) {
                    if (values.put(index, VariableInfo(names[index], value.take(MAX_VALUE_LENGTH), type)) == null) pending--
                }
                maybeFinish()
            }

            override fun tooManyChildren(remaining: Int) {
                synchronized(values) { listed = true }
                maybeFinish()
            }

            override fun setAlreadySorted(alreadySorted: Boolean) {}
            override fun setErrorMessage(errorMessage: String) = finish()
            override fun setErrorMessage(errorMessage: String, link: XDebuggerTreeNodeHyperlink?) = finish()
            override fun setMessage(message: String, icon: Icon?, attributes: SimpleTextAttributes, link: XDebuggerTreeNodeHyperlink?) {}
            override fun isObsolete() = finished.get() || isObsolete()
        })
    }

    /** The value text a presentation renders (e.g. `"Ann"`, `42`, `{ArrayList@123} size = 3`). */
    private fun render(p: XValuePresentation): String {
        val out = StringBuilder()
        p.renderValue(object : XValuePresentation.XValueTextRenderer {
            override fun renderValue(value: String) { out.append(value) }
            override fun renderStringValue(value: String) { out.append('"').append(value).append('"') }
            override fun renderNumericValue(value: String) { out.append(value) }
            override fun renderKeywordValue(value: String) { out.append(value) }
            override fun renderValue(value: String, key: TextAttributesKey) { out.append(value) }
            override fun renderStringValue(value: String, additionalSpecialCharsToHighlight: String?, maxLength: Int) {
                out.append('"').append(value.take(maxLength)).append('"')
            }
            override fun renderComment(comment: String) { out.append(' ').append(comment) }
            override fun renderSpecialSymbol(symbol: String) { out.append(symbol) }
            override fun renderError(error: String) { out.append(error) }
        })
        return out.toString()
    }
}
