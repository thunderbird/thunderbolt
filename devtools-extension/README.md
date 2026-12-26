# Thunderbolt ESP Inspector

A Firefox and Chrome devtools panel that lists the [Embedded Surface Protocol](../docs/internals/architecture/embedded-surface-protocol.md)
messages a dev build exchanges with HTML artifacts and native browser pages: direction, session, method, id, the
round-trip time of each reply, and the full JSON of any row.

It reads a tap in `src/components/embedded/surface-inspector.ts`, which is compiled out of production builds
(`import.meta.env.DEV`). The panel polls the page's own traffic buffer with `inspectedWindow.eval`, so nothing runs
inside the page, the extension asks for no host permissions, and it works on any address. There is no build step.

## Install

- **Chrome / Edge:** `chrome://extensions` → Developer mode → Load unpacked → pick this folder.
- **Firefox:** `about:debugging#/runtime/this-firefox` → Load Temporary Add-on → pick `manifest.json`.

Then run the app with `bun dev`, open it in the tab, open devtools, and choose **Thunderbolt ESP**.

## Limits

- It works where the app runs in a browser tab, so it sees artifact traffic. Native browser pages exist only in the
  Tauri app, whose webview has no extension support; use the webview's own inspector there and read
  `window.__thunderboltEspTraffic` in its console.
- Strings over 2,000 characters are cut in the panel's copy.
- Messages are shown as the app saw them, which can include page content. Don't share a screenshot of the panel from a
  session with private data.
