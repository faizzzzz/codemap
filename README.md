# CodeMap

A live architecture map of your code, built for **reviewing changes** rather than reading lines.
Instead of a text diff, a change shows up as nodes on the map, nested in their packages and classes,
with the functions that call it (**up the stack**) and the functions it calls (**down the stack**).

An IntelliJ plugin and a VS Code extension share one graph UI.

```
 IntelliJ plugin (Kotlin)                      VS Code extension (TypeScript)
 PSI/UAST extractor ─┐                         ┌─ symbol, call and type hierarchy providers
 live PSI listener   ├─ CodeGraph JSON ──┐ ┌───┤  git CLI (Myers line diff)
  git / gh CLI      ─┘                   │ │   └─ (debug API, later)
                                         ▼ ▼
                         webview/ — shared UI (Cytoscape + ELK)
                         loaded in JCEF (IntelliJ) or a Webview (VS Code)
```

## Layout

| Path | What |
|---|---|
| `webview/` | Shared graph UI. `src/model.ts` defines the graph schema and host messages. |
| `intellij/` | IntelliJ plugin: extractor, live updates, JCEF tool window. |
| `vscode/` | VS Code extension: graph from VS Code language features, git comparison, Webview panel. |

## What works now (Milestone 1)

- **Three levels:** Packages → Classes (inside packages) → Methods (inside classes inside packages).
  Drill in with Enter or double-click; Backspace goes up.
- **Review mode:** shows only changed code plus its impact up and down the call stack, to a depth of 1–3 hops or all.
  Selecting a node traces its full caller/callee chain. The **Changes** panel lists every change with ↑callers / ↓callees counts.
- **Live:** the IntelliJ map rebuilds about 400 ms after you stop typing, re-reading only files that changed.
  When the nodes and edges are unchanged, positions stay put.
- **Follow caret:** the declaration under the editor caret is highlighted on the map. Double-click a node to open it.
- **Git comparison:** the **Compare** setting marks what changed against the merge-base with the default branch (**Branch**) or against HEAD (**Uncommitted**), unsaved edits included. Changed lines are mapped onto methods and classes (added / modified), and deleted methods appear as removed "ghost" boxes. Calls removed from modified code are not detected yet.
- **Pull requests:** **Compare → Pull request** reviews the checked-out branch's GitHub PR against the merge-base with its target branch, with the PR's title linked in the status bar. **PRs** lists open pull requests; **Review** checks one out (`gh pr checkout`) and puts it on the map. It refuses while tracked files have uncommitted changes. Needs the [GitHub CLI](https://cli.github.com) signed in (`gh auth login`).
- **Debugger overlay:** when a debug session pauses, the paused thread's call stack is drawn on the map: every method on it is shown (even outside the current view), outlined in pink and joined caller → callee, with the selected frame strongest. Calls the map does not draw, such as through a lambda or library code, get a dashed link. The **Call stack** panel lists the frames, folding library frames; double-click one to open it at the paused line. It updates as you step and clears when the program resumes.
- **VS Code:** **CodeMap: Open Map** opens the same map in an editor tab beside the code. It is built from VS Code's own language features (document symbols, call hierarchy, type hierarchy), so it works for any language whose extension provides them: TypeScript and JavaScript out of the box, Java with the Java extension pack. It updates as you type, follows the caret, opens code on double-click, follows the VS Code theme, and supports **Uncommitted** and **Branch** comparison. Pull requests and the debugger overlay are IntelliJ-only so far. It needs a trusted folder.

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

**VS Code extension** (builds the web UI into `vscode/media`):

```powershell
cd vscode; npm install; npm run build
```

Then open the `vscode` folder in VS Code and press F5, or run `code --extensionDevelopmentPath=<path to vscode> <project>`. Run **CodeMap: Open Map** from the Command Palette.

## Roadmap

1. ✅ Static map, three levels, review UI, live updates, follow caret.
2. ✅ **Git comparison:** branch or uncommitted changes marked on the map. Next: removed calls (resolve calls at the base revision).
3. ✅ **Pull requests:** list open PRs, check one out and review it against its target branch. Next: show review comments on nodes; review a PR without checking it out.
4. ✅ **Debugger overlay:** the paused call stack drawn on the map, updating as you step. Next: other threads; show variables from the frame on its node.
5. ✅ **VS Code extension** on the same `webview/`, from VS Code language features. Next: pull requests and the debugger overlay in VS Code; publish to the Marketplace.
6. More languages (Python via PyCharm PSI, TypeScript).
