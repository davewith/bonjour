import * as vscode from "vscode";
import type { ServerInfo } from "./server.js";

export interface PanelMessage {
  type: string;
  url?: string;
  detail?: string;
}

let panel: vscode.WebviewPanel | null = null;
let panelPort = 0;
const messages: PanelMessage[] = [];

export function panelMessages(): PanelMessage[] {
  return messages;
}

function record(message: PanelMessage | undefined): void {
  if (!message || typeof message.type !== "string") return;
  messages.push(message);
  if (messages.length > 50) messages.shift();
}

function frameHtml(server: ServerInfo): string {
  const origin = new URL(server.url).origin;
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; frame-src ${origin}; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
    />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>French lesson</title>
    <style>
      html,
      body {
        margin: 0;
        padding: 0;
        height: 100%;
        overflow: hidden;
        background: transparent;
      }
      iframe {
        border: none;
        width: 100%;
        height: 100%;
      }
    </style>
  </head>
  <body>
    <iframe id="lesson" src="${server.url}" title="French lesson"></iframe>
    <script>
      const vscode = acquireVsCodeApi();
      const frame = document.getElementById("lesson");
      frame.addEventListener("load", () => {
        vscode.postMessage({ type: "iframe-loaded", url: frame.src });
      });
      frame.addEventListener("error", () => {
        vscode.postMessage({ type: "iframe-error", url: frame.src });
      });
    </script>
  </body>
</html>`;
}

export function createOrShowPanel(server: ServerInfo): vscode.WebviewPanel {
  const column = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;
  if (panel) {
    if (panelPort === server.port) {
      panel.reveal(column);
      return panel;
    }
    // The server was restarted on a different port: portMapping is fixed at
    // creation time, so the panel has to be rebuilt against the new URL.
    panel.dispose();
    panel = null;
    panelPort = 0;
  }
  panel = vscode.window.createWebviewPanel(
    "frenchLesson",
    "French Lesson",
    column,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      portMapping: [{ webviewPort: server.port, extensionHostPort: server.port }],
    },
  );
  panel.webview.onDidReceiveMessage(record);
  panel.webview.html = frameHtml(server);
  panelPort = server.port;
  panel.onDidDispose(() => {
    panel = null;
    panelPort = 0;
  });
  return panel;
}
