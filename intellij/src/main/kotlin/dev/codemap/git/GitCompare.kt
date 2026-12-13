package dev.codemap.git

import com.intellij.execution.configurations.GeneralCommandLine
import com.intellij.execution.process.CapturingProcessHandler
import com.intellij.openapi.application.ReadAction
import com.intellij.openapi.diagnostic.thisLogger
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.SystemInfo
import java.util.Optional
import java.util.concurrent.ConcurrentHashMap

/** What the map compares the working tree against. */
enum class CompareMode(val id: String) {
    OFF("off"),
    /** Uncommitted changes: working tree vs HEAD. */
    HEAD("head"),
    /** Everything on this branch: working tree vs the merge-base with the default branch. */
    BRANCH("branch");

    companion object {
        fun of(id: String?): CompareMode = entries.firstOrNull { it.id == id } ?: BRANCH
    }
}

/** A source file that differs from the base. Paths are relative to the repository root, with `/`. */
data class ChangedFile(
    val path: String,
    /** Path at the base revision, for renames; otherwise the same as [path]. */
    val basePath: String,
    /** git status letter: A, M, D or R. */
    val status: Char,
    /** File content at the base revision; null if it did not exist there. */
    val baseText: String?,
)

data class GitSnapshot(
    val mode: CompareMode,
    val root: String? = null,
    val base: String? = null,
    val label: String = "",
    val files: List<ChangedFile> = emptyList(),
    val error: String? = null,
)

/**
 * Asks git what changed. Runs the git executable directly (no git4idea dependency), so call it
 * on a background thread and outside a read action.
 */
class GitCompare(private val project: Project) {

    /** Base-revision file contents never change, so they are cached for good. Key: "rev:path". */
    private val baseTexts = ConcurrentHashMap<String, Optional<String>>()

    fun snapshot(mode: CompareMode): GitSnapshot {
        if (mode == CompareMode.OFF) return GitSnapshot(mode)
        val projectDir = project.basePath ?: return GitSnapshot(mode, error = "The project has no folder")
        val root = git(projectDir, "rev-parse", "--show-toplevel")?.trim()
            ?: return GitSnapshot(mode, error = "Not a git repository (or git is not on the PATH)")

        val (base, label) = resolveBase(root, mode) ?: return GitSnapshot(mode, root, error = "The repository has no commits yet")

        val files = LinkedHashMap<String, ChangedFile>()
        parseNameStatus(git(root, "diff", "--name-status", "-z", "-M", base).orEmpty()).forEach { (status, basePath, path) ->
            if (isSource(path) || isSource(basePath)) {
                files[path] = ChangedFile(path, basePath, status, if (status == 'A') null else show(root, base, basePath))
            }
        }
        git(root, "ls-files", "--others", "--exclude-standard", "-z").orEmpty().split('\u0000')
            .filter { it.isNotEmpty() && isSource(it) && it !in files }
            .forEach { files[it] = ChangedFile(it, it, 'A', null) }
        // Edited in the IDE but not saved yet: git cannot see these, but the map should.
        for (path in unsavedPaths(root)) {
            if (path in files || !isSource(path)) continue
            val baseText = show(root, base, path)
            files[path] = ChangedFile(path, path, if (baseText == null) 'A' else 'M', baseText)
        }
        return GitSnapshot(mode, root, base, label, files.values.toList())
    }

    private fun resolveBase(root: String, mode: CompareMode): Pair<String, String>? {
        val head = git(root, "rev-parse", "HEAD")?.trim() ?: return null
        if (mode == CompareMode.HEAD) return head to "uncommitted changes"
        val branch = defaultBranch(root) ?: return head to "uncommitted changes (no main or master branch found)"
        val mergeBase = git(root, "merge-base", "HEAD", branch)?.trim() ?: return head to "uncommitted changes"
        return mergeBase to "changes since $branch"
    }

    /** origin's default branch if known, else a local or remote main/master. */
    private fun defaultBranch(root: String): String? {
        git(root, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD")?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
        return listOf("main", "master", "origin/main", "origin/master")
            .firstOrNull { git(root, "rev-parse", "--verify", "--quiet", "$it^{commit}") != null }
    }

    private fun show(root: String, rev: String, path: String): String? =
        baseTexts.computeIfAbsent("$rev:$path") {
            // Document text in the IDE always uses \n, so normalise the base the same way.
            Optional.ofNullable(git(root, "show", "$rev:$path")?.replace("\r\n", "\n"))
        }.orElse(null)

    private fun unsavedPaths(root: String): List<String> = ReadAction.compute<List<String>, RuntimeException> {
        val fdm = FileDocumentManager.getInstance()
        fdm.unsavedDocuments.mapNotNull { fdm.getFile(it)?.path }
    }.mapNotNull { relativeTo(root, it) }

    private fun relativeTo(root: String, path: String): String? {
        val prefix = "$root/"
        return if (path.startsWith(prefix, ignoreCase = SystemInfo.isWindows)) path.substring(prefix.length) else null
    }

    private fun git(dir: String, vararg args: String): String? {
        val cmd = GeneralCommandLine("git", *args).withWorkDirectory(dir).withCharset(Charsets.UTF_8)
        return try {
            val out = CapturingProcessHandler(cmd).runProcess(GIT_TIMEOUT_MS)
            if (out.exitCode == 0 && !out.isTimeout) out.stdout else null
        } catch (e: Exception) {
            thisLogger().info("git ${args.joinToString(" ")} failed: ${e.message}")
            null
        }
    }

    private companion object {
        const val GIT_TIMEOUT_MS = 15_000
        val SOURCE_EXTENSIONS = setOf("java", "kt")

        fun isSource(path: String) = path.substringAfterLast('.', "") in SOURCE_EXTENSIONS

        /** Parses `git diff --name-status -z` output into (status, basePath, path). */
        fun parseNameStatus(out: String): List<Triple<Char, String, String>> {
            val tokens = out.split('\u0000').filter { it.isNotEmpty() }
            val result = ArrayList<Triple<Char, String, String>>()
            var i = 0
            while (i < tokens.size) {
                val status = tokens[i][0]
                if (status == 'R' || status == 'C') {
                    if (i + 2 >= tokens.size) break
                    result += Triple(if (status == 'R') 'R' else 'A', tokens[i + 1], tokens[i + 2])
                    i += 3
                } else {
                    if (i + 1 >= tokens.size) break
                    result += Triple(status, tokens[i + 1], tokens[i + 1])
                    i += 2
                }
            }
            return result
        }
    }
}
