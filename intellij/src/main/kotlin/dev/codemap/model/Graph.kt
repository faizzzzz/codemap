package dev.codemap.model

// Mirrors webview/src/model.ts — keep the two in step. Serialized with Gson (nulls omitted).

object Kinds {
    const val PACKAGE = "package"
    const val CLASS = "class"
    const val INTERFACE = "interface"
    const val ENUM = "enum"
    const val METHOD = "method"
    const val FIELD = "field"

    const val CALLS = "calls"
    const val EXTENDS = "extends"
    const val IMPLEMENTS = "implements"
    /** From an implementing/overriding method to the method it overrides. */
    const val OVERRIDES = "overrides"
    /** From a method to a field it reads or writes. */
    const val READS = "reads"
    const val WRITES = "writes"
    /** From a method (or a class body) to a class its code names without calling it: a type, an isinstance check, a class kept in a variable. */
    const val USES = "uses"
}

data class GraphNode(
    val id: String,
    val kind: String,
    val name: String,
    val parent: String? = null,
    val fileUrl: String? = null,
    val offset: Int? = null,
    val language: String? = null,
    /** Short annotation names, e.g. "GetMapping"; null when there are none worth showing. */
    val annotations: List<String>? = null,
    /** "added" | "modified" | "removed"; set by the git comparison (next milestone). */
    val diff: String? = null,
)

data class GraphEdge(
    val id: String,
    val source: String,
    val target: String,
    val kind: String,
    val weight: Int = 1,
    val diff: String? = null,
    /** Where the calls are made, so clicking the line can open them; at most [MAX_SITES]. */
    val sites: List<CallSite>? = null,
) {
    companion object {
        const val MAX_SITES = 50

        fun of(source: String, target: String, kind: String, weight: Int = 1, sites: List<CallSite>? = null) =
            GraphEdge("$kind:$source->$target", source, target, kind, weight, sites = sites?.ifEmpty { null })
    }
}

/** One place in the code where a relation occurs: a call, or a reference to a function. */
data class CallSite(val fileUrl: String, val offset: Int)

/** A GitHub pull request, as `gh` describes it. */
data class PullRequest(
    val number: Int,
    val title: String,
    val url: String? = null,
    val author: String? = null,
    /** Target branch, e.g. "main". */
    val baseRef: String,
    /** Source branch. */
    val headRef: String = "",
    val draft: Boolean = false,
)

/** What the diff marks on the graph are relative to. */
data class Comparison(
    /** "off" | "head" | "branch" | "pr" */
    val mode: String,
    val label: String = "",
    /** Abbreviated base commit. */
    val base: String? = null,
    /** Changed source files that are on the map. */
    val files: Int = 0,
    val error: String? = null,
    /** The pull request being reviewed, in "pr" mode. */
    val pr: PullRequest? = null,
)

data class CodeGraph(
    val nodes: List<GraphNode>,
    val edges: List<GraphEdge>,
    val generatedAt: Long,
    val comparison: Comparison? = null,
)
