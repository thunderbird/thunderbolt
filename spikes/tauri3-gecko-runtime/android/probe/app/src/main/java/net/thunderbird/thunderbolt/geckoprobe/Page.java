/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

package net.thunderbird.thunderbolt.geckoprobe;

/** The probe's app: one page whose script runs each check and reports it. */
final class Page {
  private Page() {}

  static final String CSP =
      "default-src 'self'; script-src 'self'; connect-src 'self' https://ipc.localhost";

  static final String HTML =
      "<!doctype html><meta charset=utf-8>"
          + "<meta name=viewport content='width=device-width, initial-scale=1'>"
          + "<title>Gecko probe</title>"
          + "<style>body{font:16px system-ui;margin:24px}li{margin:6px 0}</style>"
          + "<h1>Gecko embedder probe</h1><ul id=results></ul>"
          + "<script src=/main.js></script>";

  static final String SCRIPT =
      String.join(
          "\n",
          "const results = document.getElementById('results');",
          "const report = (name, ok, detail) => {",
          "  const item = document.createElement('li');",
          "  item.textContent = `${ok ? '✅' : '❌'} ${name}: ${detail}`;",
          "  results.append(item);",
          "  window.ipc.postMessage(`result:${name}:${ok ? 'ok' : 'FAIL'}:${detail}`);",
          "};",
          "report('init script', window.__probeInit === 'ran before page', String(window.__probeInit));",
          "window.__probeReply = reply =>",
          "  report('ipc round trip', reply === 'pong: hello from Gecko', reply);",
          "window.ipc.postMessage('ping:hello from Gecko');",
          "const checks = [",
          "  fetch('/bytes').then(r => r.arrayBuffer()).then(buffer => {",
          "    const bytes = new Uint8Array(buffer);",
          "    let ok = bytes.length === 6291456;",
          "    for (let i = 0; ok && i < bytes.length; i += 4099) ok = bytes[i] === i % 251;",
          "    report('large binary response', ok, `${bytes.length} bytes`);",
          "  }).catch(e => report('large binary response', false, String(e))),",
          "  (() => {",
          "    const body = new Uint8Array(5242880);",
          "    for (let i = 0; i < body.length; i++) body[i] = i % 251;",
          "    return fetch('https://ipc.localhost/echo-length', { method: 'POST', body,",
          "      headers: { 'Content-Type': 'application/octet-stream' } })",
          "      .then(r => r.text()).then(text =>",
          "        report('large binary request', text === '5242880 intact', text))",
          "      .catch(e => report('large binary request', false, String(e)));",
          "  })(),",
          "];",
          "try { eval('1'); report('CSP blocks eval', false, 'eval ran'); }",
          "catch (e) { report('CSP blocks eval', true, e.name); }",
          "const launches = Number(localStorage.getItem('launches') ?? 0) + 1;",
          "localStorage.setItem('launches', String(launches));",
          "report('launch count (storage)', true, `launch ${launches}, origin ${location.origin}`);",
          "Promise.allSettled(checks).then(() => {",
          "  location.href = 'https://example.com/';",
          "  setTimeout(() => report('navigation guard', location.host === 'tauri.localhost',",
          "    `still on ${location.href}`), 1500);",
          "});");
}
