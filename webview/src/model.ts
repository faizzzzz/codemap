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

export type CompareMode = 'off' | 'head' | 'branch';

/** What the diff marks are relative to. */
export interface Comparison {
  mode: CompareMode;
  label: string;
  /** Abbreviated base commit. */
  base?: string;
  /** Changed Java/Kotlin files. */
  files: number;
  error?: string;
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

/** Host → UI. */
export type HostMessage =
  | { type: 'graph'; graph: CodeGraph }
  | { type: 'focus'; nodeId: string }
  | ({ type: 'theme' } & Theme);

/** UI → host. */
export type UiMessage =
  | { type: 'ready' }
  | { type: 'navigate'; fileUrl: string; offset: number }
  | { type: 'refresh' }
  | { type: 'compare'; mode: CompareMode };
