// The graph schema shared by every host. The Kotlin side mirrors this in
// intellij/src/main/kotlin/dev/codemap/model/Graph.kt — keep the two in step.

export type NodeKind = 'package' | 'class' | 'interface' | 'enum' | 'method' | 'field';
/**
 * `overrides` points from an implementing method to the method it overrides;
 * `reads` and `writes` from a method to a field it uses.
 */
/** `uses`: code that names a class without calling it (a type, an isinstance check, a class kept in a variable). */
export type EdgeKind = 'calls' | 'extends' | 'implements' | 'overrides' | 'reads' | 'writes' | 'uses';
/** Set by git-aware hosts (Milestones 3–4); absent means unchanged. */
export type DiffStatus = 'added' | 'modified' | 'removed';

export interface GraphNode {
  id: string;
  kind: NodeKind;
  name: string;
  /** Containing node: a class's package, a method's class. */
  parent?: string;
  /** Host-specific file URL, used only to ask the host to navigate. */
  fileUrl?: string;
  offset?: number;
  language?: string;
  /** Short annotation names (e.g. "GetMapping"), minus noise like Override. */
  annotations?: string[];
  diff?: DiffStatus;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind: EdgeKind;
  /** How many times this relation occurs (e.g. call sites). */
  weight: number;
  /** Where the calls are made, so clicking the line can open them (capped; see MAX_SITES on the host). */
  sites?: CallSite[];
  diff?: DiffStatus;
}

/** One place in the code where a relation occurs: a call, or a reference to a function. */
export interface CallSite {
  fileUrl: string;
  offset: number;
}

export type CompareMode = 'off' | 'head' | 'branch' | 'pr';

/** A GitHub pull request, as the host's `gh` describes it. */
export interface PullRequest {
  number: number;
  title: string;
  url?: string;
  author?: string;
  /** Target branch. */
  baseRef: string;
  /** Source branch. */
  headRef: string;
  draft?: boolean;
}

/** What the diff marks are relative to. */
export interface Comparison {
  mode: CompareMode;
  label: string;
  /** Abbreviated base commit. */
  base?: string;
  /** Changed source files that are on the map. */
  files: number;
  error?: string;
  /** The pull request being reviewed, in `pr` mode. */
  pr?: PullRequest;
}

export interface CodeGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  generatedAt: number;
  comparison?: Comparison;
}

export interface Theme {
  dark: boolean;
  background?: string;
  foreground?: string;
}

/** One frame of the paused thread. `nodeId` is the method on the map, absent for library or JDK code. */
export interface StackFrame {
  label: string;
  nodeId?: string;
  fileUrl?: string;
  offset?: number;
  line?: number;
  /** The frame's local variables and parameters, for the selected frame only. */
  variables?: Variable[];
}

/** The paused debugger's call stack, innermost frame first. */
export interface DebugStack {
  thread: string;
  frames: StackFrame[];
  /** Index of the frame selected in the debugger. */
  current: number;
  session: string;
}

/** A variable in a paused frame, as the debugger shows it. */
export interface Variable {
  name: string;
  value: string;
  type?: string;
}

/** A pull request review comment, placed on the method or class around its line. */
export interface ReviewComment {
  id: number;
  nodeId?: string;
  path: string;
  line?: number;
  body: string;
  author?: string;
  url?: string;
  /** The comment it replies to, for threads. */
  replyTo?: number;
}

/** A test that reaches changed code, directly or through the methods that call it. */
export interface TestRef {
  name: string;
  fileUrl: string;
  offset: number;
  /** The changed methods it reaches. */
  reaches: string[];
}

/** What a host can do beyond showing the map; the UI offers only these. */
export interface Capabilities {
  /** Refactorings the IDE runs on a box, for any language it supports: rename and safe delete. */
  refactor?: Array<'rename' | 'safeDelete'>;
  breakpoints?: boolean;
  /** Step and resume buttons for the paused debugger. */
  debugControls?: boolean;
  /** Pull request review comments: read, and write on a box. */
  comments?: boolean;
  /** Find the tests that reach the changes. */
  tests?: boolean;
  /** Show diff: the IDE's diff viewer for a changed box. */
  diff?: boolean;
}

/** Host → UI. */
export type HostMessage =
  | { type: 'graph'; graph: CodeGraph }
  | { type: 'focus'; nodeId: string }
  | ({ type: 'theme' } & Theme)
  | { type: 'prs'; prs: PullRequest[]; error?: string }
  /** A one-off outcome to show the user, e.g. of a PR checkout. */
  | { type: 'notice'; text: string; error?: boolean }
  /** The debugger paused (a stack) or resumed (no stack). */
  | { type: 'stack'; stack?: DebugStack | null }
  | ({ type: 'capabilities' } & Capabilities)
  /** Everything the UI stored: for this project (saved views), and for the user (settings). Sent once after ready. */
  | { type: 'stored'; data: Record<string, string>; user?: Record<string, string> }
  /** Methods with a breakpoint inside them. */
  | { type: 'breakpoints'; nodeIds: string[] }
  /** Review comments of the pull request under review; an error when they could not be read. */
  | { type: 'comments'; comments: ReviewComment[]; error?: string }
  | { type: 'tests'; tests: TestRef[]; error?: string };

/** UI → host. */
export type UiMessage =
  | { type: 'ready' }
  /** Opens the file at [offset], or at [line] (1-based) when given; [focus] false leaves focus on the map. */
  | { type: 'navigate'; fileUrl: string; offset: number; line?: number; focus?: boolean }
  | { type: 'refresh' }
  | { type: 'compare'; mode: CompareMode }
  | { type: 'listPrs' }
  | { type: 'checkoutPr'; number: number }
  | { type: 'openUrl'; url: string }
  /** A script error in the page, for the host's log. */
  | { type: 'log'; text: string; level?: 'info' | 'error' }
  /** Stores a value for this project (saved views), or for the user across projects (settings); null deletes it. */
  | { type: 'store'; key: string; value: string | null; scope?: 'project' | 'user' }
  /** Opens the IDE's diff viewer: the box's file at the base revision against now, at the box. */
  | { type: 'diff'; nodeId: string }
  /** Runs an IDE refactoring; [name] is the new name for rename. */
  | { type: 'refactor'; action: 'rename' | 'safeDelete'; nodeId: string; name?: string }
  | { type: 'breakpoint'; nodeId: string }
  | { type: 'debug'; action: 'resume' | 'stepOver' | 'stepInto' | 'stepOut' }
  /** Posts a review comment on the pull request, on the first line of the box's code. */
  | { type: 'comment'; nodeId: string; body: string }
  | { type: 'tests' };
