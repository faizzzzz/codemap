import type { HostMessage, UiMessage } from './model';

declare global {
  interface Window {
    /** Injected by the IntelliJ plugin once the page has loaded (JBCefJSQuery). */
    __codemapHostSend?: (json: string) => void;
    /** Present inside a VS Code webview. */
    acquireVsCodeApi?: () => { postMessage(message: unknown): void };
    /** Entry point the IntelliJ host calls with executeJavaScript. */
    codemap?: { receive(message: HostMessage): void };
  }
}

export type HostKind = 'intellij' | 'vscode' | 'browser';

export interface Host {
  kind: HostKind;
  send(message: UiMessage): void;
}

/**
 * Connects to whichever IDE is hosting the page. The UI code never needs to
 * know which one it is: both hosts speak the same HostMessage / UiMessage.
 */
export function connect(handle: (message: HostMessage) => void): Host {
  // Errors would otherwise vanish inside the IDE's embedded browser: report them to the host's log.
  let report = (text: string) => console.error(text);
  const onMessage = (message: HostMessage) => {
    try {
      handle(message);
    } catch (e) {
      report(`handling "${message?.type}": ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    }
  };
  window.addEventListener('error', (e) => report(`${e.message} (${e.filename}:${e.lineno})`));
  window.addEventListener('unhandledrejection', (e) => report(`unhandled rejection: ${String(e.reason)}`));
  window.codemap = { receive: onMessage };

  if (window.acquireVsCodeApi) {
    const api = window.acquireVsCodeApi();
    window.addEventListener('message', (event) => onMessage(event.data as HostMessage));
    const host: Host = { kind: 'vscode', send: (m) => api.postMessage(m) };
    report = (text) => { console.error(text); host.send({ type: 'log', text }); };
    followVsCodeTheme(onMessage);
    host.send({ type: 'ready' });
    return host;
  }

  // IntelliJ injects __codemapHostSend after the page loads, so queue until then.
  const queue: UiMessage[] = [];
  const host: Host = {
    kind: 'browser',
    send(message) {
      if (window.__codemapHostSend) window.__codemapHostSend(JSON.stringify(message));
      else queue.push(message);
    },
  };
  window.addEventListener('codemap-host-ready', () => {
    host.kind = 'intellij';
    while (queue.length) host.send(queue.shift()!);
  });
  report = (text) => { console.error(text); host.send({ type: 'log', text }); };
  host.send({ type: 'ready' });
  return host;
}

/**
 * VS Code gives a webview its theme as CSS variables and a body class (vscode-light,
 * vscode-dark, vscode-high-contrast…), and updates both when the theme changes.
 * Turn them into the same theme message the IntelliJ host sends.
 */
function followVsCodeTheme(onMessage: (message: HostMessage) => void) {
  let last = '';
  const send = () => {
    const css = getComputedStyle(document.documentElement);
    const v = (name: string) => css.getPropertyValue(name).trim() || undefined;
    const cls = document.body.classList;
    const dark = cls.contains('vscode-dark') || (cls.contains('vscode-high-contrast') && !cls.contains('vscode-high-contrast-light'));
    const theme = { dark, background: v('--vscode-editor-background'), foreground: v('--vscode-editor-foreground') };
    // The page's own theme code writes to the same style attribute: only react to VS Code's changes.
    const key = JSON.stringify(theme);
    if (key === last) return;
    last = key;
    onMessage({ type: 'theme', ...theme });
  };
  // After the page's own start-up, which applies a default theme.
  setTimeout(send, 0);
  const observer = new MutationObserver(send);
  observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
}
