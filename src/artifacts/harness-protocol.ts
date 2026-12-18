/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The artifact surface of the Embedded Surface Protocol (ESP): the guest half
 * (the injected script) and the vocabulary the artifact extension adds to the
 * core in `shared/embedded-surface-protocol.ts`.
 *
 * The guest sends `ui/initialize` as its first request, declaring surface
 * `'artifact'`, over a document-owned MessageChannel port. Everything after
 * that is ESP: the host's `createSurfaceConnection`
 * answers the handshake, and then
 *
 * - host to guest: page-driver requests (`page/*`), answered from `window.__artifactHandlers`;
 * - guest to host: `ui/notifications/error` (core) and `ui/notifications/size-changed`
 *   (artifact extension: the content height, so the host can size the frame).
 *
 * The render nonce is checked once, on the `artifact-connect` handshake that transfers the port. After
 * that the port itself is the credential: it belongs to the document that created it, so a replacement
 * document can neither receive requests nor forge replies. The session id is the second guard: a message
 * naming any other session is ignored, so a previous document's traffic never reaches this one.
 *
 * Transport-level control messages (`artifact-connect`, `artifact-disconnect`) are not ESP. They carry
 * the bootstrap and the "this document is going away" signal the MessagePort cannot report itself.
 */
import { z } from 'zod'

import { clampedString } from '@shared/lib/clamped-string'
import {
  espCoreMethods,
  espErrorCodes,
  espGuestNotifications,
  espLimits,
  espProtocolMarker,
  espProtocolVersion,
  espRuntimeErrorParamsSchema,
} from '@shared/embedded-surface-protocol'

/** Control messages between the guest script and {@link createArtifactTransport}. Not ESP traffic. */
export const artifactTransportMessages = {
  /** Posted to the parent window with the transferred port and the render nonce. */
  connect: 'artifact-connect',
  /** Posted on the port as the document unloads. */
  disconnect: 'artifact-disconnect',
} as const

/** Methods the artifact surface adds to ESP. The page-driver `page/*` requests are the host-to-guest half. */
export const artifactNotifications = {
  /** Guest to host: the content height changed. Params: `{ height }`. */
  sizeChanged: 'ui/notifications/size-changed',
  /** Guest to host: the user clicked a web link the sandbox cannot follow. Params: `{ url }`. */
  openLink: 'ui/notifications/open-link',
} as const

export type HarnessErrorReason = 'exception' | 'unhandled-rejection' | 'handler'

/** A runtime error the guest reported, after validation. */
export type HarnessError = { reason: HarnessErrorReason; message: string }

/** Core `ui/notifications/error` params plus the artifact's `reason`. A bad reason costs the label, not the error. */
export const artifactRuntimeErrorParamsSchema = espRuntimeErrorParamsSchema.extend({
  reason: z.enum(['exception', 'unhandled-rejection', 'handler']).catch('exception'),
})

/** `ui/notifications/size-changed` params. Non-finite heights are rejected; the frame clamps the rest. */
export const artifactSizeParamsSchema = z.object({ height: z.number().finite() })

/** `ui/notifications/open-link` params. The host still checks the scheme: the guest is untrusted. */
export const artifactOpenLinkParamsSchema = z.object({ url: z.string().max(2048) })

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

/** Turn a harness error into a single human-readable line. */
export const formatHarnessError = (error: HarnessError): string =>
  `${harnessErrorLabels[error.reason]}: ${error.message}`

/** The same line for an error a native webview's document reports, which names its text `detail`. */
export const formatArtifactError = (error: { reason: HarnessErrorReason; detail: string }): string =>
  formatHarnessError({ reason: error.reason, message: error.detail })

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

/** What a native webview's host reads from the document, in place of the iframe's ESP notifications. */
const nativeMetricsSchema = z.object({
  height: z.number().finite(),
  error: z
    .object({
      reason: z.enum(['exception', 'unhandled-rejection', 'handler']),
      detail: clampedString(espLimits.runtimeError),
    })
    .nullable(),
})
export type NativeArtifactMetrics = z.infer<typeof nativeMetricsSchema>

/** Parse the string `native-metrics.js` returns; the page wrote it, so anything off-shape is rejected. */
export const parseNativeMetrics = (raw: unknown): NativeArtifactMetrics =>
  nativeMetricsSchema.parse(JSON.parse(z.string().max(8_192).parse(raw)))

/**
 * The ESP guest script, injected as the FIRST script in the artifact document
 * so it wins the race to install listeners before any agent-authored script can
 * throw or overwrite `window.onerror`.
 *
 * It sends `ui/initialize` at once, before the page runs, so the handshake is
 * the first thing on the port and every later error notification queues behind
 * it in order. Height reporting waits for `load`: the first `size-changed` is
 * also what verification reads as "the page finished loading".
 *
 * A capture-phase `error` listener is used so real script exceptions are caught
 * before any agent handler. Failed subresource loads (a 404 or CSP-blocked
 * image/font/script) are deliberately ignored so a non-essential asset can't fail
 * an otherwise-working page. Inline-JS syntax errors are caught earlier by the
 * static check, and external scripts (which the offline CSP blocks) are rejected
 * there too — so ignoring subresource errors here loses no real coverage.
 */
const harnessScript = (nonce: string, sessionId: string): string => `<script>
(function () {
  var NONCE = ${JSON.stringify(nonce)};
  var SESSION_ID = ${JSON.stringify(sessionId)};
  var PROTOCOL = ${JSON.stringify(espProtocolMarker)};
  var channel = new MessageChannel();
  // Bound diagnostics both here and in the host-side schema.
  var MAX_MESSAGE = ${espLimits.runtimeError};
  function post(msg) {
    msg.jsonrpc = '2.0';
    msg.protocol = PROTOCOL;
    msg.sessionId = SESSION_ID;
    try { channel.port1.postMessage(msg); } catch (e) {}
  }
  function notify(method, params) { post({ method: method, params: params }); }
  function reportError(reason, message) {
    var text = String(message || 'Error').slice(0, MAX_MESSAGE);
    // A top-level native webview has no parent to hear the port; its host reads the first error from here.
    if (!window.__artifactError) { window.__artifactError = { reason: reason, detail: text }; }
    notify(${JSON.stringify(espGuestNotifications.runtimeError)}, { reason: reason, message: text });
  }
  window.addEventListener('error', function (e) {
    var t = e.target;
    // Ignore failed subresource loads (img/script/link 404s); only report real exceptions.
    if (t && t !== window && t.tagName) {
      return;
    }
    reportError('exception', (e.message || 'Error') + (e.filename ? ' @ ' + e.filename : '') + (e.lineno ? ':' + e.lineno : ''));
  }, true);
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason;
    var message = r && typeof r.message === 'string' ? r.message : '';
    var stack = r && typeof r.stack === 'string' ? r.stack : '';
    var detail = message && stack && stack.split('\\n', 1)[0].indexOf(message) === -1 ? message + '\\n' + stack : stack || message || String(r);
    reportError('unhandled-rejection', detail);
  });
  function measureAndSend() {
    // body.scrollHeight (not documentElement) so the frame can also SHRINK — the root's
    // scrollHeight is floored at the viewport height the parent just set, which would make
    // the reported height monotonic and leave dead space under short/collapsing artifacts.
    var h = document.body ? document.body.scrollHeight : (document.documentElement ? document.documentElement.scrollHeight : 0);
    notify(${JSON.stringify(artifactNotifications.sizeChanged)}, { height: h });
  }
  // The sandbox cannot follow a link, so a user's click on a web link goes to the host, which opens it in a
  // browser tab. Only inside a frame: a top-level native webview has no host to hear it and navigates itself.
  if (window.parent !== window) {
    // Bubble phase: after the page's own handlers and the element picker, which cancels the click it consumes.
    document.addEventListener('click', function (e) {
      if (!e.isTrusted || e.defaultPrevented || e.button !== 0) { return; }
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) { return; }
      var el = e.target;
      var a = el && el.closest ? el.closest('a[href]') : null;
      if (!a || a.hasAttribute('download') || !/^https?:$/.test(a.protocol)) { return; }
      // An in-page anchor stays in the page. Read the attribute: in a srcdoc frame the resolved href is the host's.
      if ((a.getAttribute('href') || '').charAt(0) === '#') { return; }
      e.preventDefault();
      notify(${JSON.stringify(artifactNotifications.openLink)}, { url: a.href });
    }, false);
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
  // Host-to-guest requests. Handlers are registered by the page drivers on
  // window.__artifactHandlers. Every request gets an answer, so the host
  // resolves instead of waiting out its deadline: invalidRequest for a malformed
  // request, methodNotFound for an unknown method, internalError for a handler
  // that threw. Anything outside this session or without the ESP marker is
  // not ours and is ignored without an answer.
  var hasOwn = Object.prototype.hasOwnProperty;
  var isId = function (id) { return typeof id === 'number' && isFinite(id) && Math.floor(id) === id; };
  var replyError = function (id, code, message) { post({ id: id, error: { code: code, message: message } }); };
  channel.port1.onmessage = function (e) {
    var d = e.data;
    var isObject = !!d && typeof d === 'object' && !Array.isArray(d);
    if (!isObject || d.protocol !== PROTOCOL || d.sessionId !== SESSION_ID) { return; }
    // Replies (the answer to ui/initialize) need no action here.
    if (d.method === undefined && ('result' in d || 'error' in d)) { return; }
    if (d.jsonrpc !== '2.0' || typeof d.method !== 'string' || (d.id !== undefined && !isId(d.id))) {
      if (isId(d.id)) { replyError(d.id, ${espErrorCodes.invalidRequest}, 'Invalid Request'); }
      return;
    }
    // A request without an id is a notification: nothing to answer.
    if (d.id === undefined) { return; }
    var handlers = window.__artifactHandlers || {};
    if (!hasOwn.call(handlers, d.method)) { replyError(d.id, ${espErrorCodes.methodNotFound}, 'Method not found'); return; }
    var handler = handlers[d.method];
    var reply = function (result) { post({ id: d.id, result: result === undefined ? null : result }); };
    // A thrown handler answers internalError and also reports the throw to the host as a
    // runtime error, so a broken artifact is visible rather than looking empty.
    var replyFailed = function (err) {
      var message = String((err && err.message) || err).slice(0, MAX_MESSAGE);
      reportError('handler', message);
      replyError(d.id, ${espErrorCodes.internalError}, message);
    };
    try {
      Promise.resolve(handler(d.params)).then(reply, replyFailed);
    } catch (err) { replyFailed(err); }
  };

  // A port belongs to this document, unlike WindowProxy. Close on pagehide too:
  // a BFCache restoration must never replay input queued before navigation.
  window.addEventListener('pagehide', function () {
    try { channel.port1.postMessage({ type: ${JSON.stringify(artifactTransportMessages.disconnect)} }); } catch (e) {}
    channel.port1.close();
  }, { once: true });

  // Bootstrap before any artifact script runs. No host request is ever sent via
  // WindowProxy, so a replacement document cannot receive input or a new port.
  parent.postMessage({ artifactNonce: NONCE, type: ${JSON.stringify(artifactTransportMessages.connect)} }, '*', [channel.port2]);

  // The handshake: ESP's first request. Queued on the port until the host starts it.
  post({
    id: 1,
    method: ${JSON.stringify(espCoreMethods.initialize)},
    params: {
      protocolVersion: ${espProtocolVersion},
      surface: 'artifact',
      name: 'HTML artifact',
      runtime: { name: 'thunderbolt-artifact-harness', version: '1' },
      capabilities: { errors: true }
    }
  });

  window.addEventListener('load', function () {
    setTimeout(function () {
      measureAndSend();
      if (typeof ResizeObserver !== 'undefined' && document.documentElement) {
        new ResizeObserver(reportHeight).observe(document.documentElement);
      }
    }, 0);
  });
})();
</script>`

/** Where a leading comment ends, as the HTML parser reads it (including `<!-->`), or -1 when it never closes. */
const commentEnd = (html: string, start: number): number => {
  if (html.startsWith('<!-->', start)) {
    return start + 5
  }
  if (html.startsWith('<!--->', start)) {
    return start + 6
  }
  const closers = ['-->', '--!>'].map((closer) => html.indexOf(closer, start + 4)).filter((index) => index >= 0)
  return closers.length ? Math.min(...closers) + (html.startsWith('--!>', Math.min(...closers)) ? 4 : 3) : -1
}

/** The offset after the whitespace, comments and doctype that may precede a document without changing how it renders. */
const prologueEnd = (html: string): number => {
  let at = html.length - html.trimStart().length
  while (html.startsWith('<!--', at)) {
    const end = commentEnd(html, at)
    if (end < 0) {
      return at
    }
    at = end + (html.length - html.slice(end).trimStart().length - end)
  }
  const doctype = html.slice(at).match(/^<!doctype[^>]*>/i)
  return doctype ? at + doctype[0].length : at
}

/**
 * Splice `injected` markup in before any agent content. It goes at the start of the document, not at the first
 * textual `<head>`: a script placed ahead of `<head>`, or a `<head>` hidden in a comment or `<textarea>`, must not
 * run before the policy or leave it inert. A `<meta>` there still lands in the head the parser creates.
 */
const injectBeforeContent = (html: string, injected: string): string => {
  const at = prologueEnd(html)
  return html.slice(0, at) + injected + html.slice(at)
}

/**
 * Wrap agent-authored HTML with the network-policy `<meta>` and the
 * error-reporting harness, injected before any agent content so the policy
 * holds and the harness runs before any agent script. Used identically for
 * hidden verification and visible rendering, so what we verify is exactly what
 * we show.
 *
 * SECURITY INVARIANT: a visible render only happens after verification passes,
 * and both use this exact wrapping — so if the injection ever lands somewhere
 * inert (e.g. a page that hides `<head>` inside a comment), verification simply
 * never completes the handshake and the artifact is rejected rather than shown
 * without its CSP. Do not add a render path that skips verification.
 */
export const wrapArtifactHtml = (html: string, nonce: string, sessionId: string, driverSource = ''): string =>
  injectBeforeContent(html, `${cspMetaTag()}${harnessScript(nonce, sessionId)}<script>${driverSource}</script>`)

/**
 * Wrap the (partial) HTML for the scripts-off streaming preview: inject ONLY the
 * offline CSP `<meta>` (no harness — the preview iframe runs no scripts), so the
 * live preview is bound by the same no-network policy and a streaming artifact
 * cannot beacon out via a subresource (`<img>`, CSS `url()`) before it's verified.
 */
/**
 * A scripts-off preview has no script to hand a clicked link to the host, so its links are made inert instead of
 * letting the frame navigate itself away. The rest of the frame still scrolls.
 */
const previewLinkStyle = '<style>a{pointer-events:none!important}</style>'

export const wrapArtifactPreviewHtml = (html: string): string =>
  injectBeforeContent(html, cspMetaTag() + previewLinkStyle)
