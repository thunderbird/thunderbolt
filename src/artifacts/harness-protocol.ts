/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The harness speaks JSON-RPC 2.0 over a document-owned MessageChannel port.
 *
 * - Host to guest: requests `{ jsonrpc, id, method, params }`.
 * - Guest to host: replies `{ jsonrpc, id, result }` or `{ jsonrpc, id, error }`, and
 *   id-less notifications (`esp/ready`, `esp/height`, `esp/error`,
 *   `esp/disconnect`).
 *
 * The render nonce is checked once, on the `artifact-connect` handshake that transfers
 * the port. After that the port itself is the credential: it belongs to the document
 * that created it, so a replacement document can neither receive requests nor forge replies.
 */
import { z } from 'zod'

import { type JsonRpcError, espNotifications } from '@shared/embedded-surface-protocol'
import { clampedString } from '@shared/lib/clamped-string'

export type HarnessErrorReason = 'exception' | 'unhandled-rejection' | 'handler'

/** A guest-to-host message, normalized from its JSON-RPC wire form by {@link parseHarnessMessage}. */
export type HarnessMessage =
  | { type: 'ready' }
  | { type: 'disconnect' }
  | { type: 'height'; height: number }
  | { type: 'error'; reason: HarnessErrorReason; detail: string }
  /** Success reply to a {@link HarnessRequest}, correlated by `id`. */
  | { type: 'reply'; id: number; result: unknown }
  /** Error reply to a {@link HarnessRequest}, correlated by `id`. */
  | { type: 'reply-error'; id: number; error: JsonRpcError }

export type HarnessRequest = {
  jsonrpc: '2.0'
  id: number
  method: string
  params: unknown
}

/**
 * Content-Security-Policy applied to every rendered artifact via an injected
 * `<meta http-equiv>` tag. Artifacts render from self-contained content: inline
 * JS/CSS run (and may `eval`), and images/fonts/media may use `data:`/`blob:` URIs,
 * but network subresources and scripted requests are denied — `connect-src`
 * falls back to `default-src 'none'`, so no `fetch`/XHR/WebSocket or external scripts, styles, fonts, or
 * images can load. Combined with the iframe `sandbox` (never `allow-same-origin`),
 * an artifact cannot reach the parent origin or load network subresources.
 *
 * Residual limitation (no clean CSP/sandbox token closes it): a script can still
 * navigate its OWN frame (`location = ...`, `<meta http-equiv=refresh>`), which
 * issues an outbound GET the fetch directives never see — so an artifact must not
 * be trusted with sensitive user-entered input.
 */
export const artifactCsp =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; media-src data: blob:; worker-src blob:; base-uri 'none'; form-action 'none'"

const cspMetaTag = (): string => `<meta http-equiv="Content-Security-Policy" content="${artifactCsp}">`

/** Turn a harness error message into a single human-readable line. */
export const formatHarnessError = (message: Extract<HarnessMessage, { type: 'error' }>): string => {
  const label = harnessErrorLabels[message.reason]
  return `${label}: ${message.detail}`
}

/**
 * What each failure reads as to the user.
 *
 * A lookup rather than a ternary chain, so adding a `reason` to the union is a
 * compile error here rather than a silent fall-through to "Uncaught error".
 */
const harnessErrorLabels: Record<HarnessErrorReason, string> = {
  exception: 'Uncaught error',
  'unhandled-rejection': 'Unhandled promise rejection',
  // A host request the page answered by throwing. The host still gets its
  // `null`, so the gesture fails quietly; this is what makes the *cause* visible.
  handler: 'Error answering a host request',
}

const jsonrpc = z.literal('2.0')
const replyId = z.number().int()

/** Page scripts can overwrite their harness, so the host bounds all reported diagnostic text. */
const harnessMessageSchema = z.union([
  z
    .object({ jsonrpc, id: replyId, error: z.object({ code: z.number().int(), message: clampedString(2_000) }) })
    .transform((m): HarnessMessage => ({ type: 'reply-error', id: m.id, error: m.error })),
  z
    .object({ jsonrpc, id: replyId, result: z.unknown() })
    .refine((m) => 'result' in m)
    .transform((m): HarnessMessage => ({ type: 'reply', id: m.id, result: m.result })),
  z.object({ jsonrpc, method: z.literal(espNotifications.ready) }).transform((): HarnessMessage => ({ type: 'ready' })),
  z
    .object({ jsonrpc, method: z.literal(espNotifications.disconnect) })
    .transform((): HarnessMessage => ({ type: 'disconnect' })),
  z
    .object({
      jsonrpc,
      method: z.literal(espNotifications.height),
      params: z.object({ height: z.number().finite() }),
    })
    .transform((m): HarnessMessage => ({ type: 'height', height: m.params.height })),
  z
    .object({
      jsonrpc,
      method: z.literal(espNotifications.error),
      params: z.object({
        reason: z.enum(['exception', 'unhandled-rejection', 'handler']),
        detail: clampedString(2_000),
      }),
    })
    .transform((m): HarnessMessage => ({ type: 'error', reason: m.params.reason, detail: m.params.detail })),
])

/**
 * Validate a message received through the bound document port; callers validate each method's result.
 * Returns null for anything that is not a well-formed guest message. A host cannot answer a malformed
 * guest message (the guest never sends requests), so it is dropped.
 */
export const parseHarnessMessage = (data: unknown): HarnessMessage | null => {
  const parsed = harnessMessageSchema.safeParse(data)
  return parsed.success ? parsed.data : null
}

/**
 * The error/ready-reporting script, injected as the FIRST script in the
 * artifact document so it wins the race to install listeners before any
 * agent-authored script can throw or overwrite `window.onerror`.
 *
 * A capture-phase `error` listener is used so real script exceptions are caught
 * before any agent handler. Failed subresource loads (a 404 or CSP-blocked
 * image/font/script) are deliberately ignored so a non-essential asset can't fail
 * an otherwise-working page. Inline-JS syntax errors are caught earlier by the
 * static check, and external scripts (which the offline CSP blocks) are rejected
 * there too — so ignoring subresource errors here loses no real coverage.
 *
 */
const harnessScript = (nonce: string): string => `<script>
(function () {
  var NONCE = ${JSON.stringify(nonce)};
  var channel = new MessageChannel();
  // Bound diagnostics both here and in the host-side schema.
  var MAX_DETAIL = 2000;
  function post(msg) {
    msg.jsonrpc = '2.0';
    try { channel.port1.postMessage(msg); } catch (e) {}
  }
  function notify(method, params) { post({ method: method, params: params }); }
  window.addEventListener('error', function (e) {
    var t = e.target;
    // Ignore failed subresource loads (img/script/link 404s); only report real exceptions.
    if (t && t !== window && t.tagName) {
      return;
    }
    notify('esp/error', { reason: 'exception', detail: ((e.message || 'Error') + (e.filename ? ' @ ' + e.filename : '') + (e.lineno ? ':' + e.lineno : '')).slice(0, MAX_DETAIL) });
  }, true);
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason;
    var message = r && typeof r.message === 'string' ? r.message : '';
    var stack = r && typeof r.stack === 'string' ? r.stack : '';
    var detail = message && stack && stack.split('\\n', 1)[0].indexOf(message) === -1 ? message + '\\n' + stack : stack || message || String(r);
    notify('esp/error', { reason: 'unhandled-rejection', detail: detail });
  });
  function measureAndSend() {
    // body.scrollHeight (not documentElement) so the frame can also SHRINK — the root's
    // scrollHeight is floored at the viewport height the parent just set, which would make
    // the reported height monotonic and leave dead space under short/collapsing artifacts.
    var h = document.body ? document.body.scrollHeight : (document.documentElement ? document.documentElement.scrollHeight : 0);
    notify('esp/height', { height: h });
  }
  var rafPending = false;
  function reportHeight() {
    // Coalesce ResizeObserver bursts (animations, transitions) to one report per frame so
    // we don't postMessage — and re-render the parent — dozens of times per second.
    if (rafPending) { return; }
    rafPending = true;
    requestAnimationFrame(function () { rafPending = false; measureAndSend(); });
  }
  window.__artifactHandlers = window.__artifactHandlers || {};
  // Host-to-guest JSON-RPC requests. Handlers are registered by the artifact channel
  // module on window.__artifactHandlers. Every request gets an answer, so the host
  // resolves instead of waiting out its timeout: -32600 for a malformed request,
  // -32601 for an unknown method, -32603 for a handler that threw.
  var hasOwn = Object.prototype.hasOwnProperty;
  var isId = function (id) { return typeof id === 'number' && isFinite(id) && Math.floor(id) === id; };
  var replyError = function (id, code, message) { post({ id: id, error: { code: code, message: message } }); };
  channel.port1.onmessage = function (e) {
    var d = e.data;
    var isObject = !!d && typeof d === 'object' && !Array.isArray(d);
    if (!isObject || d.jsonrpc !== '2.0' || typeof d.method !== 'string' || (d.id !== undefined && !isId(d.id))) {
      replyError(isObject && isId(d.id) ? d.id : null, -32600, 'Invalid Request');
      return;
    }
    // A request without an id is a notification: nothing to answer.
    if (d.id === undefined) { return; }
    var handlers = window.__artifactHandlers || {};
    if (!hasOwn.call(handlers, d.method)) { replyError(d.id, -32601, 'Method not found'); return; }
    var handler = handlers[d.method];
    var reply = function (result) { post({ id: d.id, result: result === undefined ? null : result }); };
    // A thrown handler answers -32603 and also reports the throw to the host as a
    // runtime error, so a broken artifact is visible rather than looking empty.
    var replyFailed = function (err) {
      var message = String((err && err.message) || err).slice(0, MAX_DETAIL);
      notify('esp/error', { reason: 'handler', detail: message });
      replyError(d.id, -32603, message);
    };
    try {
      Promise.resolve(handler(d.params)).then(reply, replyFailed);
    } catch (err) { replyFailed(err); }
  };

  // A port belongs to this document, unlike WindowProxy. Close on pagehide too:
  // a BFCache restoration must never replay input queued before navigation.
  window.addEventListener('pagehide', function () {
    notify('esp/disconnect');
    channel.port1.close();
  }, { once: true });

  // Bootstrap before any artifact script runs. No host request is ever sent via
  // WindowProxy, so a replacement document cannot receive input or a new port.
  parent.postMessage({ artifactNonce: NONCE, type: 'artifact-connect' }, '*', [channel.port2]);

  window.addEventListener('load', function () {
    setTimeout(function () {
      notify('esp/ready');
      measureAndSend();
      if (typeof ResizeObserver !== 'undefined' && document.documentElement) {
        new ResizeObserver(reportHeight).observe(document.documentElement);
      }
    }, 0);
  });
})();
</script>`

/**
 * Build a host-to-guest JSON-RPC request.
 *
 * Sent only through the channel established by the original document. Never
 * send requests to the frame's WindowProxy, which survives navigation.
 */
export const artifactRequest = (id: number, method: string, params: unknown): HarnessRequest => ({
  jsonrpc: '2.0',
  id,
  method,
  params,
})

/** Splice `injected` markup into the document `<head>` (creating one if absent), before any agent content. */
const injectIntoHead = (html: string, injected: string): string => {
  const headMatch = html.match(/<head\b[^>]*>/i)
  if (headMatch?.index !== undefined) {
    const at = headMatch.index + headMatch[0].length
    return html.slice(0, at) + injected + html.slice(at)
  }

  const htmlMatch = html.match(/<html\b[^>]*>/i)
  if (htmlMatch?.index !== undefined) {
    const at = htmlMatch.index + htmlMatch[0].length
    return html.slice(0, at) + `<head>${injected}</head>` + html.slice(at)
  }

  const doctypeMatch = html.match(/<!doctype[^>]*>/i)
  if (doctypeMatch?.index !== undefined) {
    const at = doctypeMatch.index + doctypeMatch[0].length
    return html.slice(0, at) + injected + html.slice(at)
  }

  return injected + html
}

/**
 * Wrap agent-authored HTML with the network-policy `<meta>` and the
 * error-reporting harness, injected at the very start of `<head>` (created if
 * absent) so the harness runs before any agent script. Used identically for
 * hidden verification and visible rendering, so what we verify is exactly what
 * we show.
 *
 * SECURITY INVARIANT: a visible render only happens after verification passes,
 * and both use this exact wrapping — so if the injection ever lands somewhere
 * inert (e.g. a page that hides `<head>` inside a comment), verification simply
 * never sends `esp/ready` and the artifact is rejected rather than shown
 * without its CSP. Do not add a render path that skips verification.
 */
export const wrapArtifactHtml = (html: string, nonce: string, driverSource = ''): string =>
  injectIntoHead(html, `${cspMetaTag()}${harnessScript(nonce)}<script>${driverSource}</script>`)

/**
 * Wrap the (partial) HTML for the scripts-off streaming preview: inject ONLY the
 * offline CSP `<meta>` (no harness — the preview iframe runs no scripts), so the
 * live preview is bound by the same no-network policy and a streaming artifact
 * cannot beacon out via a subresource (`<img>`, CSS `url()`) before it's verified.
 */
export const wrapArtifactPreviewHtml = (html: string): string => injectIntoHead(html, cspMetaTag())
