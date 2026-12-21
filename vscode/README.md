# ReviewMap

A live architecture map of your code, built for **reviewing changes**.

ReviewMap shows packages, classes and the calls between methods instead of lines of code. Changes on your branch, in your working copy or in a pull request are marked on the map, along with what they affect up and down the call stack.

## Getting started

1. Open a folder with source code (TypeScript, JavaScript, Python, Java, Go, C# and any language with a VS Code language extension).
2. Run **ReviewMap: Open Map** from the Command Palette (Ctrl+Shift+P).
3. The map shows its boxes within seconds and fills in the calls as the language server reports them. It is cached, so reopening the folder is quick.

## Reviewing changes

- **Compare** (on the map's toolbar): mark uncommitted changes, or everything on your branch since it left the default branch.
- **Review changes**: show only the changes and the code they call or that calls them, to the depth you pick.
- **PRs**: check out a GitHub pull request (needs the `gh` CLI) and review it on the map.
- The **Changes** panel lists changes riskiest first: the ones the most code depends on.

## Getting around

- Click a box to see its code in the editor; double-click or Enter to drill in, Backspace to go up.
- `/` or Ctrl+N: go to any package, class or method.
- ↑ / ↓ move to a caller or callee, ← / → switch between them.
- Drag to move the view; Alt-drag moves a box. Right-click a box for more.
- ⚙ (Ctrl+,): theme, colour-blind-safe colours, layout direction, mouse and keyboard shortcuts.

## Settings

| Setting | What it does |
|---|---|
| `codemap.include` | Which files go on the map (a glob). |
| `codemap.exclude` | Files to leave off: dependencies, build output and tests by default. |
| `codemap.compare` | What is marked as changed when the map first opens. |
| `codemap.maxFiles` | At most this many files are read. |

ReviewMap also has a JetBrains plugin (IntelliJ IDEA, PyCharm, WebStorm and the rest) with the same map.

## Licence

MIT
