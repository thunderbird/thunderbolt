/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Sanitizers for untrusted text shown to the operator, shared by the terminal
 * front ends (which style it) and the ACP server (which sends it as-is).
 */

/**
 * Matches whole ANSI escape sequences: CSI (`ESC[…`), OSC (`ESC]…` up to a BEL
 * or ST terminator), and any other `ESC`-introduced form (two-byte escapes down
 * to a lone `ESC`). The lone-`ESC` alternative is last so a split or unterminated
 * sequence still loses its introducer and degrades to inert printable text. The
 * OSC body is a negated class (not `.*?`) so an unterminated introducer stops at
 * the next `ESC`/BEL instead of rescanning to the end — keeping the pass linear
 * on hostile input like a long run of bare `ESC]`.
 */
const escapeSequencePattern = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]?/g
/**
 * Matches lone C0/C1 control bytes (and DEL) that survive escape-sequence
 * removal, deliberately sparing tab (`\x09`) and newline (`\x0a`) — the only
 * whitespace the renderer lays out on.
 */
const controlCharPattern = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g

/**
 * Neutralizes terminal control sequences in untrusted text (tool output,
 * model-influenced arguments, assistant prose) before it reaches the operator's
 * terminal. Strips ANSI escape sequences — OSC 52 clipboard writes, window-title
 * and hyperlink spoofs, CSI cursor moves — and lone control bytes, while
 * preserving the tab and newline the renderer relies on. Apply this at the trust
 * boundary, before wrapping the text in the app's own color SGR.
 *
 * @param text - the untrusted text to sanitize
 * @returns the text with escape sequences and stray control bytes removed
 */
export const sanitizeTerminalText = (text: string): string =>
  text.replace(escapeSequencePattern, '').replace(controlCharPattern, '')

/**
 * Sanitizes untrusted text for an approval summary and keeps it on one visible
 * line so model-controlled whitespace cannot imitate prompt structure.
 *
 * @param text - the model-controlled approval text
 * @returns terminal-safe text with tabs and newlines rendered literally
 */
export const sanitizePermissionText = (text: string): string =>
  sanitizeTerminalText(text).replaceAll('\n', '\\n').replaceAll('\t', '\\t')
