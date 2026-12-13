import * as vscode from 'vscode';
import type { NodeKind } from '../../webview/src/model';

/** A class-like or method-like declaration in one file. Lines are 0-based and inclusive. */
export interface Decl {
  id: string;
  kind: NodeKind;
  name: string;
  /** Containing node id: a class's package, a method's class. */
  parent: string;
  /** Qualified name of a class (e.g. "demo.Discount"), or of a method's owner. */
  qname: string;
  start: vscode.Position;
  /** Where the name is: what call and type hierarchy are asked about. */
  selection: vscode.Position;
  startLine: number;
  endLine: number;
  offset: number;
  annotations?: string[];
  /** The box for a file's top-level functions, not a declaration in the source. */
  module?: boolean;
}

export interface FileDecls {
  /** Package id and display name. */
  pkgId: string;
  pkgName: string;
  decls: Decl[];
}

const CLASS_KINDS = new Map<vscode.SymbolKind, NodeKind>([
  [vscode.SymbolKind.Class, 'class'],
  [vscode.SymbolKind.Struct, 'class'],
  [vscode.SymbolKind.Object, 'class'],
  [vscode.SymbolKind.Interface, 'interface'],
  [vscode.SymbolKind.Enum, 'enum'],
]);
const METHOD_KINDS = new Set([vscode.SymbolKind.Method, vscode.SymbolKind.Constructor, vscode.SymbolKind.Function]);
const VARIABLE_KINDS = new Set([vscode.SymbolKind.Variable, vscode.SymbolKind.Constant, vscode.SymbolKind.Property, vscode.SymbolKind.Field]);
const CONTAINER_KINDS = new Set([vscode.SymbolKind.Namespace, vscode.SymbolKind.Module, vscode.SymbolKind.Package]);
/** Annotations that say nothing about how code is reached. */
const NOISE_ANNOTATIONS = new Set(['Override', 'SuppressWarnings', 'Deprecated', 'Nullable', 'NonNull', 'NotNull', 'SafeVarargs']);
/** Languages whose files declare a package; elsewhere the folder is the package. */
const PACKAGE_LANGUAGES = new Set(['java', 'kotlin', 'scala', 'groovy']);

/**
 * Turns a document's symbols into map declarations. Ids follow the IntelliJ plugin where the
 * language allows (Java: `cls:pkg.Class`, `fn:pkg.Class#method(params)`); elsewhere classes are
 * qualified by their file, and a file's top-level functions belong to a box named after the file.
 */
export function declarations(doc: vscode.TextDocument, relPath: string, symbols: Array<vscode.DocumentSymbol | vscode.SymbolInformation>): FileDecls {
  const text = doc.getText();
  const javaLike = PACKAGE_LANGUAGES.has(doc.languageId);
  const pkgMatch = javaLike ? /^\s*package\s+([\w.]+)/m.exec(text) : null;
  const dir = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';
  const pkgName = javaLike ? pkgMatch?.[1] ?? '' : dir;
  const pkgId = `pkg:${pkgName || '<default>'}`;
  const fileName = relPath.slice(relPath.lastIndexOf('/') + 1);
  const decls: Decl[] = [];
  const ids = new Set<string>();
  const unique = (id: string) => {
    let out = id;
    for (let n = 2; ids.has(out); n++) out = `${id}~${n}`;
    ids.add(out);
    return out;
  };

  const classQName = (name: string, outer?: Decl) =>
    outer ? `${outer.qname}.${name}` : javaLike ? (pkgName ? `${pkgName}.${name}` : name) : `${relPath}:${name}`;

  let moduleDecl: Decl | undefined;
  /** The box holding a file's top-level functions (Kotlin's FileKt, a TypeScript module). */
  const moduleOwner = (): Decl => {
    if (!moduleDecl) {
      const qname = javaLike ? `${pkgName ? `${pkgName}.` : ''}${fileName}` : relPath;
      moduleDecl = {
        id: unique(`cls:${qname}`), kind: 'class', name: fileName, parent: pkgId, qname,
        start: new vscode.Position(0, 0), selection: new vscode.Position(0, 0), startLine: 0, endLine: Math.max(0, doc.lineCount - 1), offset: 0, module: true,
      };
      decls.push(moduleDecl);
    }
    return moduleDecl;
  };

  const annotationsOf = (range: vscode.Range, selection: vscode.Position): string[] | undefined => {
    const head = doc.getText(new vscode.Range(range.start, selection));
    const found = [...head.matchAll(/@([A-Za-z_][\w.]*)/g)].map((m) => m[1].split('.').pop()!).filter((a) => !NOISE_ANNOTATIONS.has(a));
    return found.length ? [...new Set(found)] : undefined;
  };

  /** `const f = () => …` and `f = function …` are functions too. */
  const holdsFunction = (s: vscode.DocumentSymbol) => {
    const after = doc.getText(new vscode.Range(s.selectionRange.end, s.range.end)).slice(0, 300);
    return /^[^=;{]*=\s*(async\s+)?(function\b|(\([^)]*\)|[\w$]+)\s*(:[^=]+)?=>)/.test(after);
  };

  const addMethod = (s: vscode.DocumentSymbol, owner: Decl) => {
    const m = /^([^(<:]*)(\([^)]*\))?/.exec(s.name);
    const name = (m?.[1] ?? s.name).trim() || s.name;
    const params = (m?.[2] ?? '()').replace(/\s+/g, '');
    decls.push({
      id: unique(`fn:${owner.qname}#${name}${params}`), kind: 'method', name, parent: owner.id, qname: owner.qname,
      start: s.range.start, selection: s.selectionRange.start, startLine: s.range.start.line, endLine: s.range.end.line,
      offset: doc.offsetAt(s.selectionRange.start), annotations: annotationsOf(s.range, s.selectionRange.start),
    });
  };

  const walk = (syms: vscode.DocumentSymbol[], owner?: Decl) => {
    for (const s of syms) {
      const classKind = CLASS_KINDS.get(s.kind);
      if (classKind) {
        const name = owner && owner !== moduleDecl ? `${owner.name}.${s.name}` : s.name;
        const qname = classQName(s.name, owner && owner !== moduleDecl ? owner : undefined);
        const cls: Decl = {
          id: unique(`cls:${qname}`), kind: classKind, name, parent: pkgId, qname,
          start: s.range.start, selection: s.selectionRange.start, startLine: s.range.start.line, endLine: s.range.end.line,
          offset: doc.offsetAt(s.selectionRange.start), annotations: annotationsOf(s.range, s.selectionRange.start),
        };
        decls.push(cls);
        walk(s.children, cls);
      } else if (METHOD_KINDS.has(s.kind) || (VARIABLE_KINDS.has(s.kind) && holdsFunction(s))) {
        // Nested functions belong to the function around them: not walked.
        addMethod(s, owner ?? moduleOwner());
      } else if (CONTAINER_KINDS.has(s.kind)) {
        walk(s.children, owner);
      }
    }
  };
  walk(toDocumentSymbols(symbols));
  return { pkgId, pkgName, decls };
}

/** Some language servers return flat SymbolInformation: rebuild the nesting from the ranges. */
function toDocumentSymbols(symbols: Array<vscode.DocumentSymbol | vscode.SymbolInformation>): vscode.DocumentSymbol[] {
  if (!symbols.length || 'children' in symbols[0]) return symbols as vscode.DocumentSymbol[];
  const flat = (symbols as vscode.SymbolInformation[])
    .map((s) => new vscode.DocumentSymbol(s.name, s.containerName ?? '', s.kind, s.location.range, s.location.range))
    .sort((a, b) => a.range.start.compareTo(b.range.start) || b.range.end.compareTo(a.range.end));
  const roots: vscode.DocumentSymbol[] = [];
  const stack: vscode.DocumentSymbol[] = [];
  for (const s of flat) {
    while (stack.length && !stack[stack.length - 1].range.contains(s.range)) stack.pop();
    (stack.length ? stack[stack.length - 1].children : roots).push(s);
    stack.push(s);
  }
  return roots;
}
