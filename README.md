# ReviewMap

A live architecture map of your code, built for **reviewing changes** rather than reading lines.
Instead of a text diff, a change shows up as nodes on the map, nested in their packages and classes,
with the functions that call it (**up the stack**) and the functions it calls (**down the stack**).

An IntelliJ plugin and a VS Code extension share one graph UI. MIT licensed.

## Install

**JetBrains IDEs** (IntelliJ IDEA, PyCharm, WebStorm, GoLand and the rest, 2025.1 or later): **Settings › Plugins › ⚙ › Install Plugin from Disk…** and pick `codemap-intellij-<version>.zip` from a [release](https://github.com/faizzzzz/reviewmap/releases). Then open **View › Tool Windows › ReviewMap**. Java, Kotlin and Python are mapped in depth; other languages through the IDE's own structure view and references.

**VS Code** (1.90 or later): **Extensions › ⋯ › Install from VSIX…** and pick `codemap.vsix` from a release. Then run **ReviewMap: Open Map** from the Command Palette.

Once they are on the marketplaces, search for ReviewMap there instead.

### First steps

1. Open the map. A big project opens on the Packages view: select a package and press Enter to see its classes.
2. Pick what counts as changed with **Compare** on the toolbar (uncommitted, or your whole branch), or check out a pull request with **PRs**.
3. Turn on **Review changes** to see only the changes and what they affect, riskiest first in the **Changes** panel.
4. Click a box to see its code; drag to move around; ⚙ for colours, layout direction and shortcuts.

```
 IntelliJ plugin (Kotlin)                      VS Code extension (TypeScript)
  PSI extractors    ─┐                         ┌─ symbol, call and type hierarchy providers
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
  Selecting a node traces its full caller/callee chain. The **Changes** panel lists every change with ↑callers / ↓callees counts, riskiest first.
- **Live:** the IntelliJ map rebuilds about 400 ms after you stop typing, re-reading only files that changed.
  When the nodes and edges are unchanged, positions stay put.
- **Follow caret:** the declaration under the editor caret is highlighted on the map. Double-click a node to open it.
- **Git comparison:** the **Compare** setting marks what changed against the merge-base with the default branch (**Branch**) or against HEAD (**Uncommitted**), unsaved edits included. Changed lines are mapped onto methods and classes (added / modified), and deleted methods appear as removed "ghost" boxes. Calls removed from modified code are not detected yet.
- **Pull requests:** **Compare → Pull request** reviews the checked-out branch's GitHub PR against the merge-base with its target branch, with the PR's title linked in the status bar. **PRs** lists open pull requests; **Review** checks one out (`gh pr checkout`) and puts it on the map. It refuses while tracked files have uncommitted changes. Needs the [GitHub CLI](https://cli.github.com) signed in (`gh auth login`).
- **Debugger overlay:** when a debug session pauses, the paused thread's call stack is drawn on the map: every method on it is shown (even outside the current view), outlined in pink and joined caller → callee, with the selected frame strongest. Calls the map does not draw, such as through a lambda or library code, get a dashed link. The **Call stack** panel lists the frames, folding library frames; double-click one to open it at the paused line. It updates as you step and clears when the program resumes.
- **VS Code:** **ReviewMap: Open Map** opens the same map in an editor tab beside the code. It is built from VS Code's own language features (document symbols, call hierarchy, type hierarchy), so it works for any language whose extension provides them: TypeScript and JavaScript out of the box, Java with the Java extension pack. It updates as you type, follows the caret, opens code on double-click, follows the VS Code theme, and supports **Uncommitted** and **Branch** comparison. Pull requests, the debugger overlay, tests to run, review comments, fields and refactorings other than rename are IntelliJ-only so far. It needs a trusted folder.
- **Flowchart layout:** lines run at right angles in their own lanes, around boxes rather than through them. Click a line to open the code where the call is made; click again for the line's next call. The footer explains each line style.
- **Every language the IDE understands:** besides the dedicated Java/Kotlin and Python extractors, a general one maps any other language from what every IntelliJ language plugin provides: the Structure view (classes and functions), Find Usages (what each declaration is) and reference resolution (calls). So JavaScript, TypeScript, Go, PHP, Ruby, Rust, C/C++ and others are mapped in the IntelliJ IDEs that support them (WebStorm, GoLand, PhpStorm, RubyMine, RustRover, CLion, IntelliJ IDEA Ultimate). It maps packages (folders), classes, functions and calls; inheritance and fields need a dedicated extractor. Markup and data files, build scripts, tests and vendored folders (`node_modules`, `vendor`...) are left out.
- **Python:** with JetBrains' Python plugin installed (free, for IntelliJ IDEA Community or Ultimate), Python code is mapped too: packages from folders, classes (an `ABC` or `Protocol` subclass is an interface), a file's functions in a box named after it, calls through `self.x.method()`, and Git comparison. Tests (`tests/`, `test_*.py`) and virtualenvs are left out.

### Working from the map

- **Code in the editor:** clicking a method or class shows its code in the editor without taking focus from the map (**Show ▾ › Open code on click**). A changed box offers **Show diff**, in the inspector and its right-click menu, which opens the IDE's diff viewer at that box against the base revision.
- **Reading changes on the map:** changed boxes are tinted inside as well as outlined (green added, orange modified, red removed), so the change still shows when selected; selection is a blue glow. In review, a blue outline means the box **calls a change** (it may behave differently now) and purple means it is **called by a change** (unchanged, but the changed code depends on it). **Settings › Change colours** offers a colour-blind-safe set instead.
- **Right-click a box:** open its code; **Show callers** / **Show callees** add the next level to the map; **Show what it runs** lights everything it calls, three calls deep; **Trace paths with…** then a click on another box lights the call paths between the two in gold, whichever way they run (down or up the stack). A banner says what is lit; Esc or a click on the background clears it.
- **Refactor from the map:** **Rename…** and **Safe delete…** run the IDE's own refactorings, so every reference is updated, in any language the IDE can refactor. In VS Code, Rename uses the language's rename provider.
- **Unused code:** a method nothing calls (and that is not an entry point or an override) gets a dotted grey border, and the inspector says so.
- **Breakpoints and the debugger:** right-click a method to add or remove a breakpoint, shown as a red dot on its box. While paused, the **Call stack** panel has Resume and Step buttons, and the paused frame's variables show beside its box.
- **Review:** the Changes panel lists changes riskiest first (most code depends on them). **Find tests for these changes** (IntelliJ) lists the tests that reach them, directly or through their callers, and the changes no test reaches. In a pull request review, GitHub review comments show on the boxes they are about (💬), and **Comment on the pull request…** posts a new one (on the line when GitHub allows it, otherwise on the file).
- **Fields:** **Show ▾ › Fields** draws each class's fields, with dotted lines from the methods that read them and solid lines from those that write them (IntelliJ: Java, Kotlin and Python).
- **Uses:** **Show ▾ › Uses** draws a faint dashed line wherever code names a class without calling it: a class kept in an attribute (`introspection_class = OracleIntrospection`), a type, an `isinstance` / `instanceof` check, a class literal. A use between two boxes that already have a call or inheritance line is left out. Off by default: on django it adds about 1,900 lines to 22,000. The inspector always lists a class's **uses** and **used by**. IntelliJ only; VS Code's language servers don't report it.
- **Entry points:** methods nothing in the project calls because a framework or the runtime does (web handlers, scheduled jobs, `main`). **Views › Start from an entry point…** lists them; picking one shows what it runs.
- **Getting around:** **Go to symbol** (`/` or Ctrl+N) finds any package, class or method by fuzzy name. ↑ and ↓ move to a caller or a callee of the selected method, ← and → switch between the alternatives, Enter opens the code. **Views** saves named views of the map per project. **Show ▾** holds the display options (methods in classes, fields, lines, open on click, follow caret); **Panel** hides the side panel, and its divider resizes it.
- **Moving around:** dragging anywhere, on a box too, moves the view, so a zoomed-in box can't be knocked out of place. Right-drag and middle-drag also move the view (a right-click that doesn't move still opens the menu); the wheel zooms.
- **Moving boxes:** Alt-drag moves a box, or turn on **Show ▾ › Move boxes** to drag boxes directly. A moved box keeps right-angled, rounded lines; Ctrl+Z puts it back, and **Layout** routes everything again.
- **Settings (⚙, Ctrl+,):** theme (follow the IDE, light or dark), change colours, text size, line style (rounded, square, or curves), spacing, **layout direction** (top to bottom or left to right), what dragging, right-drag, middle-drag and the wheel do, open on click, follow caret, when big projects open on Packages, and every keyboard shortcut (click a shortcut to remove it, **+** to record a new one). Settings belong to you, not the project: IntelliJ keeps them in its application settings, VS Code in its global state.

## Large projects

Measured on popular open-source projects (shallow clones, December 2026):

| Project | Map | First map | After an edit | Switching branches | Reopening |
|---|---|---|---|---|---|
| django (Python, IntelliJ) | 16,700 boxes, 22,000 lines | 13 s | 30 ms | not measured yet | same as first map (IntelliJ keeps nothing between sessions yet) |
| guava (Java, IntelliJ) | 16,400 boxes, 28,800 lines | 6 s | 50 ms | not measured yet | same as first map |
| nest (TypeScript, VS Code) | 7,500 boxes, 5,500 call lines | 25 s, review ready in 21 s (was 6 minutes) | a second or two | 1.6 s (22 files differ) | 2 s (from the cache) |

- **Where the time goes:** the first map is read once, in the background; after that only changed files are re-read. In VS Code, the boxes come from each file's outline (most of nest's 20 s). Calls in TypeScript and JavaScript are read by the TypeScript compiler, VS Code's own copy, in one pass over the whole project in a background thread (nest: 1,500 files in 2 s; the language server took 6 minutes and found fewer calls). Other languages ask their language server one method at a time, which on a big project takes minutes the first time. Meanwhile the map shows its boxes, reads the changed files first, then the callers and callees of the changes, so a review is ready long before the rest.
- **Switching branches, checking out a pull request, stepping through commits:** VS Code keeps the last few versions of every file it has read, so going back to a branch or commit seen before re-reads nothing, and a file whose lines moved does not make the files calling into it be read again. The cache lives in the workspace's storage, so this carries over between sessions.
- **Large maps open on the Packages view** (over 300 classes): select a package and press Enter to see its classes. The layout runs in a background worker, so the map never freezes; a map with many lines gets quicker layout settings (django's package view: 3 s instead of 16 s). Maps of over 120 boxes are packed tighter, and zoomed far out, package and class titles grow so they stay readable. A very dense package can still lay out very wide (django's `db.models`, 544 boxes): use Review or **Show callers / callees** to work on a slice of it.
- **Measuring:** `gradlew test --tests *ExtractBenchmarkTest -Dcodemap.benchmark=<source folder>` times the IntelliJ extractors on any project. `npm run bench -- <git folder> [<ref>]` (in `vscode/`) times VS Code on a project: the first map with a pull-request-sized change, then switching to `<ref>` (default `HEAD~30`) and back; `CODEMAP_NO_COMPILER=1` measures the language-server path instead. Both IDEs log each map's size and timings (IntelliJ: idea.log, "ReviewMap map"; VS Code: the ReviewMap output channel).

## Develop

**Web UI alone** (uses a sample PR, no IDE needed):

```powershell
cd webview; npm install; npm run dev
```

**IntelliJ plugin** (needs JDK 21; builds the web UI automatically):

```powershell
cd intellij; .\gradlew.bat runIde
```

That starts a sandbox IntelliJ IDEA with the plugin installed. Open a Java or Kotlin project and open the **ReviewMap** tool window on the right.

**VS Code extension** (builds the web UI into `vscode/media`):

```powershell
cd vscode; npm install; npm run build
```

Then open the `vscode` folder in VS Code and press F5, or run `code --extensionDevelopmentPath=<path to vscode> <project>`. Run **ReviewMap: Open Map** from the Command Palette.

**Unit tests** (no IDE window needed): each extractor maps a small sample project and checks its packages, classes, methods, calls, call sites, inheritance, fields and base revisions. Java, Kotlin and Python have their own; the general extractor is tested on Groovy and against the Java extractor's answers.

```powershell
cd intellij; .\gradlew.bat test
```

```powershell
cd vscode; npm test
```

A new language with a dedicated extractor gets a test like `intellij/src/test/kotlin/dev/codemap/extract/PythonExtractTest.kt`.

**VS Code integration test:** opens a TypeScript demo project in a real VS Code with the extension (your installed VS Code, in a separate throwaway profile) and checks its map: classes, an interface, module functions, calls across files and their call sites, inheritance, and the changed, added and removed methods against the last commit.

```powershell
cd vscode; npm run test:integration
```

To try the extension by hand on the same demo, create it, then open it with the extension loaded:

```powershell
cd vscode; npm run demo -- C:\temp\codemap-demo
```

```powershell
code --extensionDevelopmentPath=C:\Coding\CodeMap\vscode C:\temp\codemap-demo
```

## Release

Versions: `intellij/build.gradle.kts` (or `-PcodemapVersion`) and `vscode/package.json` carry the same version.

```powershell
cd intellij; .\gradlew.bat buildPlugin verifyPlugin
```

```powershell
cd vscode; npm run package
```

These give `intellij/build/distributions/codemap-intellij-<version>.zip` (checked by JetBrains' Plugin Verifier; `-PverifyIdes=recommended` checks every IDE JetBrains recommends, a large download) and `vscode/codemap.vsix`.

**GitHub Actions:** every push runs both IDEs' tests and the plugin verifier (`.github/workflows/ci.yml`). Pushing a tag such as `v0.1.0` builds both packages, attaches them to a GitHub release, and publishes each to its marketplace when its token is a repository secret (`.github/workflows/release.yml` lists them).

## Roadmap

1. ✅ Static map, three levels, review UI, live updates, follow caret.
2. ✅ **Git comparison:** branch or uncommitted changes marked on the map. Next: removed calls (resolve calls at the base revision).
3. ✅ **Pull requests:** list open PRs, check one out and review it against its target branch. Next: review a PR without checking it out.
4. ✅ **Debugger overlay:** the paused call stack drawn on the map, updating as you step. Next: other threads; the debugger overlay in VS Code.
5. ✅ **VS Code extension** on the same `webview/`, from VS Code language features. Next: pull requests and the debugger overlay in VS Code; publish to the Marketplace.
6. ✅ **More languages:** Python through the Python plugin, and every other language the IDE understands through the general extractor, with automated tests. Next: dedicated extractors (inheritance, fields) for TypeScript and Go.
7. ✅ **Working from the map:** code in the editor and the IDE diff viewer from a box, rename and safe delete, breakpoints and stepping, tests to run, review comments, fields, entry-point flows, go to symbol, saved views. Next: layer rules checked by an AI model against the intended architecture; profiler hotspots; inserting a call by drawing a line.
