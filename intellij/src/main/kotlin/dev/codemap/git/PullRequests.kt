package dev.codemap.git

import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import dev.codemap.model.PullRequest
import java.util.concurrent.ConcurrentHashMap

/** A list of pull requests, or why there is none. */
data class PrList(val prs: List<PullRequest> = emptyList(), val error: String? = null)

/** What [PullRequests.current] found for the checked-out branch. */
data class CurrentPr(val pr: PullRequest? = null, val error: String? = null)

/**
 * Pull requests on GitHub, through the GitHub CLI (`gh`), which already handles sign-in and
 * GitHub Enterprise hosts. Blocking: call off the EDT and outside read actions.
 */
object PullRequests {
    private const val FIELDS = "number,title,url,author,baseRefName,headRefName,isDraft"
    private const val GH_TIMEOUT_MS = 20_000
    private const val CHECKOUT_TIMEOUT_MS = 120_000
    /** `gh pr view` goes over the network; the map rebuilds on every edit, so remember the answer a while. */
    private const val CURRENT_TTL_MS = 5 * 60_000L

    private const val NO_GH = "Install the GitHub CLI (gh) and run `gh auth login` to review pull requests"

    private data class Cached(val at: Long, val value: CurrentPr)
    /** Key: "root|branch". */
    private val currentCache = ConcurrentHashMap<String, Cached>()

    /** The open pull request whose head is the checked-out branch, if there is one. */
    fun current(root: String, branch: String): CurrentPr {
        val key = "$root|$branch"
        currentCache[key]?.takeIf { System.currentTimeMillis() - it.at < CURRENT_TTL_MS }?.let { return it.value }
        val r = Cli.run(root, GH_TIMEOUT_MS, "gh", "pr", "view", "--json", FIELDS) ?: return CurrentPr(error = NO_GH)
        val value = when {
            r.ok -> parse(r.stdout)?.let { pr -> CurrentPr(pr) } ?: CurrentPr(error = "gh returned something unexpected")
            r.stderr.contains("no pull requests found", ignoreCase = true) ->
                CurrentPr(error = "No pull request for branch $branch. Pick one under PRs, or push this branch and open one.")
            else -> CurrentPr(error = "gh: ${r.message}")
        }
        // Network trouble is worth retrying soon; a real answer is kept for the TTL.
        if (value.pr != null || value.error?.startsWith("No pull request") == true) {
            currentCache[key] = Cached(System.currentTimeMillis(), value)
        }
        return value
    }

    fun forget() = currentCache.clear()

    fun list(root: String): PrList {
        val r = Cli.run(root, GH_TIMEOUT_MS, "gh", "pr", "list", "--state", "open", "--limit", "50", "--json", FIELDS)
            ?: return PrList(error = NO_GH)
        if (!r.ok) return PrList(error = "gh: ${r.message}")
        val array = runCatching { JsonParser.parseString(r.stdout).asJsonArray }.getOrNull()
            ?: return PrList(error = "gh returned something unexpected")
        return PrList(array.mapNotNull { pr(it) })
    }

    /**
     * Checks out pull request [number] as a local branch. Refuses when tracked files have
     * uncommitted changes, so nobody's work gets mixed into the PR or lost. Returns an error
     * message, or null on success.
     */
    fun checkout(root: String, number: Int): String? {
        val status = Cli.run(root, GH_TIMEOUT_MS, "git", "status", "--porcelain", "--untracked-files=no")
            ?: return "git is not on the PATH"
        if (!status.ok) return "git: ${status.message}"
        if (status.stdout.isNotBlank()) {
            val files = status.stdout.lines().filter { it.isNotBlank() }
            return "Commit or stash your changes first (${files.size} changed file${if (files.size == 1) "" else "s"}, " +
                "e.g. ${files.first().drop(3).trim()})"
        }
        val r = Cli.run(root, CHECKOUT_TIMEOUT_MS, "gh", "pr", "checkout", number.toString()) ?: return NO_GH
        if (!r.ok) return "gh pr checkout: ${r.message}"
        forget()
        // The PR is compared with its target branch, so bring that up to date too. Best effort.
        current(root, branchName(root) ?: return null).pr?.let { pr ->
            Cli.run(root, CHECKOUT_TIMEOUT_MS, "git", "fetch", "--quiet", "origin", pr.baseRef)
        }
        return null
    }

    fun branchName(root: String): String? =
        Cli.run(root, GH_TIMEOUT_MS, "git", "symbolic-ref", "--quiet", "--short", "HEAD")
            ?.takeIf { it.ok }?.stdout?.trim()?.takeIf { it.isNotEmpty() }

    private fun parse(json: String): PullRequest? = runCatching { pr(JsonParser.parseString(json)) }.getOrNull()

    private fun pr(e: JsonElement): PullRequest? {
        val o = e as? JsonObject ?: return null
        return PullRequest(
            number = o.get("number")?.asInt ?: return null,
            title = o.str("title").orEmpty(),
            url = o.str("url"),
            author = (o.get("author") as? JsonObject)?.str("login"),
            baseRef = o.str("baseRefName") ?: return null,
            headRef = o.str("headRefName").orEmpty(),
            draft = o.get("isDraft")?.takeIf { it.isJsonPrimitive }?.asBoolean == true,
        )
    }

    private fun JsonObject.str(key: String): String? = get(key)?.takeIf { it.isJsonPrimitive }?.asString
}
