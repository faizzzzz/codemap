// The graph schema shared by every host. The Kotlin side mirrors this in
// intellij/src/main/kotlin/dev/codemap/model/Graph.kt — keep the two in step.

export type NodeKind = 'package' | 'class' | 'interface' | 'enum' | 'method';
/** `overrides` points from an implementing method to the method it overrides. */
export type EdgeKind = 'calls' | 'extends' | 'implements' | 'overrides';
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
  diff?: DiffStatus;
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
  /** Changed Java/Kotlin files. */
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
}

/** The paused debugger's call stack, innermost frame first. */
export interface DebugStack {
  thread: string;
  frames: StackFrame[];
  /** Index of the frame selected in the debugger. */
  current: number;
  session: string;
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
  | { type: 'stack'; stack?: DebugStack | null };

/** UI → host. */
export type UiMessage =
  | { type: 'ready' }
  | { type: 'navigate'; fileUrl: string; offset: number }
  | { type: 'refresh' }
  | { type: 'compare'; mode: CompareMode }
  | { type: 'listPrs' }
  | { type: 'checkoutPr'; number: number }
  | { type: 'openUrl'; url: string }
  /** A script error in the page, for the host's log. */
  | { type: 'log'; text: string };
