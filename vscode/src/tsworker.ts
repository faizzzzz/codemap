// Reads calls and inheritance for a whole TypeScript / JavaScript project in one pass with the
// TypeScript compiler, in a worker thread (see tsreader.ts). The language server answers the same
// questions one method at a time, which takes minutes on a big project; this takes seconds.
//
// The compiler is VS Code's own copy (or the workspace's), loaded at run time: nothing is bundled.

import { parentPort } from 'worker_threads';

/* eslint-disable @typescript-eslint/no-explicit-any -- the compiler is loaded at run time, without its types */
type TS = any;
type Node = any;

export interface TsRequest {
  /** typescript.js to load. */
  tsPath: string;
  /** The workspace folder's tsconfig.json, for paths and options; absent: defaults. */
  configPath?: string;
  /** Every TypeScript / JavaScript file on the map: the program, so calls between them resolve. */
  files: string[];
  /** The files whose calls are wanted now. */
  walk: string[];
  /** Unsaved editor text, by path. */
  overrides: Record<string, string>;
}

export interface TsCall {
  /** Where the innermost named function around the call has its name, and the call's line. */
  fromLine: number;
  fromChar: number;
  line: number;
  toFile: string;
  toLine: number;
  toChar: number;
  toName: string;
  /** Offset of the called name in the calling file. */
  at: number;
}

export interface TsSuper {
  line: number;
  character: number;
  toFile: string;
  toLine: number;
  toChar: number;
  toName: string;
}

export type TsResponse =
  | { ok: true; files: Record<string, { calls: TsCall[]; supers: TsSuper[] }>; programMs: number; walkMs: number }
  | { ok: false; error: string };

let ts: TS | undefined;
let loadedFrom: string | undefined;
let previous: any;

function load(tsPath: string): TS {
  if (!ts || loadedFrom !== tsPath) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    ts = require(tsPath);
    loadedFrom = tsPath;
    previous = undefined;
  }
  return ts;
}

const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();

function options(t: TS, configPath: string | undefined): any {
  let base: any = {};
  if (configPath) {
    const read = t.readConfigFile(configPath, t.sys.readFile);
    if (!read.error) {
      const dir = configPath.replace(/[\\/][^\\/]*$/, '');
      base = t.parseJsonConfigFileContent(read.config, t.sys, dir, undefined, configPath).options;
    }
  }
  return {
    ...base,
    // Read only: no output, JavaScript too, and no type packages that may not be installed.
    noEmit: true, allowJs: true, checkJs: false, skipLibCheck: true, types: [], composite: false,
    incremental: false, declaration: false, sourceMap: false, jsx: base.jsx ?? t.JsxEmit.Preserve,
    experimentalDecorators: base.experimentalDecorators ?? true,
    // The most forgiving resolution: paths, folders with an index, extensionless and .js imports of .ts
    // files, and no package "exports" rules. Reading the code needs every import to resolve, not to build.
    ...(process.env.CODEMAP_TS_STRICT_RESOLUTION ? {} : { module: t.ModuleKind.ESNext, moduleResolution: t.ModuleResolutionKind.Bundler, resolveJsonModule: true, allowImportingTsExtensions: true }),
  };
}

export function run(req: TsRequest): TsResponse {
  const t = load(req.tsPath);
  const started = Date.now();
  const opts = options(t, req.configPath);
  const host = t.createCompilerHost(opts, true);
  const overrides = new Map(Object.entries(req.overrides).map(([k, v]) => [norm(k), v]));
  const readFile = host.readFile.bind(host);
  host.readFile = (f: string) => overrides.get(norm(f)) ?? readFile(f);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (f: string, lang: any, onError: any, shouldCreate: any) => {
    const text = overrides.get(norm(f));
    return text !== undefined ? t.createSourceFile(f, text, lang, true) : getSourceFile(f, lang, onError, shouldCreate);
  };
  // The program of the last run is reused: after a branch switch only the files that changed are parsed again.
  const program = t.createProgram({ rootNames: req.files, options: opts, host, oldProgram: previous });
  previous = program;
  const checker = program.getTypeChecker();
  const programMs = Date.now() - started;

  const mapped = new Set(req.files.map(norm));
  /** Where a declaration's name is (a constructor's: its keyword), as the outline gives it. */
  const where = (decl: Node) => {
    const sf = decl.getSourceFile();
    const nameNode = t.isConstructorDeclaration(decl)
      ? decl.getChildren(sf).find((c: Node) => c.kind === t.SyntaxKind.ConstructorKeyword) ?? decl
      : decl.name ?? decl;
    const start = nameNode.getStart(sf);
    const lc = sf.getLineAndCharacterOfPosition(start);
    return { file: sf.fileName, line: lc.line, character: lc.character, name: nameNode.getText(sf) };
  };
  const declOf = (expr: Node): Node | undefined => {
    let sym = checker.getSymbolAtLocation(expr);
    if (sym && sym.flags & t.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
    return sym?.valueDeclaration ?? sym?.declarations?.[0];
  };
  const isNamedFunction = (n: Node) =>
    t.isFunctionDeclaration(n) || t.isMethodDeclaration(n) || t.isConstructorDeclaration(n) || t.isGetAccessor(n) || t.isSetAccessor(n)
    || ((t.isArrowFunction(n) || t.isFunctionExpression(n)) && (t.isVariableDeclaration(n.parent) || t.isPropertyDeclaration(n.parent) || t.isPropertyAssignment(n.parent)));

  const out: Record<string, { calls: TsCall[]; supers: TsSuper[] }> = {};
  const walkStart = Date.now();
  for (const file of req.walk) {
    const sf = program.getSourceFile(file);
    if (!sf) continue;
    const calls: TsCall[] = [];
    const supers: TsSuper[] = [];
    const owners: Node[] = [];
    const visit = (n: Node) => {
      // Decorators run when the class is defined, not when its methods run (as in the IntelliJ plugin).
      if (t.isDecorator(n)) return;
      const named = isNamedFunction(n);
      if (named) owners.push(n.name ? n : n.parent);
      if ((t.isCallExpression(n) || t.isNewExpression(n)) && owners.length) {
        // The called name: \`a.b.c()\` → c, \`f()\` → f, \`new X()\` → X.
        let callee = n.expression;
        while (t.isParenthesizedExpression(callee)) callee = callee.expression;
        const nameNode = t.isPropertyAccessExpression(callee) ? callee.name : callee;
        const decl = declOf(nameNode);
        if (decl) {
          let target = decl;
          // \`new X()\`: its constructor when it has one.
          if (t.isNewExpression(n) && t.isClassDeclaration(decl)) target = decl.members.find((m: Node) => t.isConstructorDeclaration(m)) ?? decl;
          const to = where(target);
          if (mapped.has(norm(to.file))) {
            const owner = where(owners[owners.length - 1]);
            calls.push({
              fromLine: owner.line, fromChar: owner.character, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line,
              toFile: to.file, toLine: to.line, toChar: to.character, toName: to.name, at: nameNode.getStart(sf),
            });
          }
        }
      }
      if ((t.isClassDeclaration(n) || t.isInterfaceDeclaration(n)) && n.name && n.heritageClauses) {
        const self = where(n);
        for (const clause of n.heritageClauses) for (const type of clause.types) {
          const decl = declOf(type.expression);
          if (!decl || !(t.isClassDeclaration(decl) || t.isInterfaceDeclaration(decl))) continue;
          const to = where(decl);
          if (mapped.has(norm(to.file))) supers.push({ line: self.line, character: self.character, toFile: to.file, toLine: to.line, toChar: to.character, toName: to.name });
        }
      }
      t.forEachChild(n, visit);
      if (named) owners.pop();
    };
    visit(sf);
    out[file] = { calls, supers };
  }
  return { ok: true, files: out, programMs, walkMs: Date.now() - walkStart };
}

parentPort?.on('message', (req: TsRequest) => {
  let res: TsResponse;
  try {
    res = run(req);
  } catch (e) {
    res = { ok: false, error: e instanceof Error ? `${e.message}\n${e.stack}` : String(e) };
  }
  parentPort!.postMessage(res);
});
