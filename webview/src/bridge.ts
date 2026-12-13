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
