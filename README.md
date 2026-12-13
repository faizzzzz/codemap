# CodeMap

A live architecture map of your code, built for **reviewing changes** rather than reading lines.
Instead of a text diff, a change shows up as nodes on the map, nested in their packages and classes,
with the functions that call it (**up the stack**) and the functions it calls (**down the stack**).

IntelliJ first, VS Code next. Both share one graph UI.

```
 IntelliJ plugin (Kotlin)                      VS Code extension (later, TypeScript)
 PSI/UAST extractor ─┐                         ┌─ LSP call hierarchy / tree-sitter
 live PSI listener   ├─ CodeGraph JSON ──┐ ┌───┤  vscode.git
 git4idea (next)    ─┘                   │ │   └─ debug API
                                         ▼ ▼
                         webview/ — shared UI (Cytoscape + ELK)
                         loaded in JCEF (IntelliJ) or a Webview (VS Code)
```

## Layout

| Path | What |
|---|---|
| `webview/` | Shared graph UI. `src/model.ts` defines the graph schema and host messages. |
| `intellij/` | IntelliJ plugin: extractor, live updates, JCEF tool window. |
| `vscode/` | (later) VS Code extension reusing `webview/`. |

## What works now (Milestone 1)

- **Three levels:** Packages → Classes (inside packages) → Methods (inside classes inside packages).
  Drill in with Enter or double-click; Backspace goes up.
- **Review mode:** shows only changed code plus its impact up and down the call stack, to a depth of 1–3 hops or all.
  Selecting a node traces its full caller/callee chain. The **Changes** panel lists every change with ↑callers / ↓callees counts.
- **Live:** the IntelliJ map rebuilds about 400 ms after you stop typing, re-reading only files that changed.
  When the nodes and edges are unchanged, positions stay put.
- **Follow caret:** the declaration under the editor caret is highlighted on the map. Double-click a node to open it.
- **Git comparison:** the **Compare** setting marks what changed against the merge-base with the default branch (**Branch**) or against HEAD (**Uncommitted**), unsaved edits included. Changed lines are mapped onto methods and classes (added / modified), and deleted methods appear as removed "ghost" boxes. Calls removed from modified code are not detected yet.

## Develop

**Web UI alone** (uses a sample PR, no IDE needed):

```powershell
cd webview; npm install; npm run dev
```

**IntelliJ plugin** (needs JDK 21; builds the web UI automatically):

```powershell
cd intellij; .\gradlew.bat runIde
```

That starts a sandbox IntelliJ IDEA with the plugin installed. Open a Java or Kotlin project and open the **CodeMap** tool window on the right.

## Roadmap

1. ✅ Static map, three levels, review UI, live updates, follow caret.
2. ✅ **Git comparison:** branch or uncommitted changes marked on the map. Next: removed calls (resolve calls at the base revision).
3. **Pull requests:** fetch the PR ref (`refs/pull/N/head`) and review it on the map. Show review comments on nodes.
4. Debugger overlay: highlight the live call stack on the map.
5. VS Code extension on the same `webview/`.
6. More languages (Python via PyCharm PSI, TypeScript).
