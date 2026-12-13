package dev.codemap.git

import com.intellij.execution.configurations.GeneralCommandLine
import com.intellij.execution.process.CapturingProcessHandler
import com.intellij.openapi.diagnostic.logger

/** Output of a finished command; [ok] when it exited with 0 in time. */
data class CliResult(val exitCode: Int, val stdout: String, val stderr: String, val timedOut: Boolean = false) {
    val ok get() = exitCode == 0 && !timedOut

    /** The most useful line to show a person when the command failed. */
    val message: String
        get() = when {
            timedOut -> "timed out"
            else -> stderr.lines().map { it.trim() }.lastOrNull { it.isNotEmpty() } ?: "exit code $exitCode"
        }
}

/** Runs command-line tools (git, gh) without IDE plugins. Blocking: call off the EDT and outside read actions. */
object Cli {
    private val LOG = logger<Cli>()

    /** Returns null when the executable could not be started at all (usually: not installed). */
    fun run(dir: String, timeoutMs: Int, vararg command: String): CliResult? {
        val cmd = GeneralCommandLine(*command)
            .withWorkDirectory(dir)
            .withCharset(Charsets.UTF_8)
            // Never wait for a prompt nobody can answer, and keep the output plain.
            .withEnvironment(mapOf("GH_PROMPT_DISABLED" to "1", "NO_COLOR" to "1", "GIT_TERMINAL_PROMPT" to "0"))
        return try {
            val out = CapturingProcessHandler(cmd).runProcess(timeoutMs)
            CliResult(out.exitCode, out.stdout, out.stderr, out.isTimeout)
        } catch (e: Exception) {
            LOG.info("${command.joinToString(" ")} could not run: ${e.message}")
            null
        }
    }
}
