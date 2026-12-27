/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import { sanitizePermissionText, sanitizeTerminalText } from './terminal-text.ts'

describe('sanitizeTerminalText — control-sequence stripping', () => {
  test('strips an OSC 52 clipboard-write sequence', () => {
    const result = sanitizeTerminalText('safe\x1b]52;c;aGVsbG8=\x07 after')
    expect(result).toBe('safe after')
    expect(result).not.toContain('\x1b')
  })

  test('strips a CSI cursor-move sequence', () => {
    expect(sanitizeTerminalText('a\x1b[2J\x1b[1;1Hb')).toBe('ab')
  })

  test('strips an OSC window-title-set sequence (BEL-terminated)', () => {
    expect(sanitizeTerminalText('\x1b]0;pwned\x07home')).toBe('home')
  })

  test('strips an OSC sequence terminated by ST (ESC backslash)', () => {
    expect(sanitizeTerminalText('\x1b]8;;http://evil\x1b\\link')).toBe('link')
  })

  test('strips an SGR color sequence embedded mid-string', () => {
    expect(sanitizeTerminalText('red\x1b[31mtext\x1b[0m!')).toBe('redtext!')
  })

  test('defangs a lone/unterminated ESC by dropping its introducer', () => {
    // A split or truncated sequence loses its ESC, leaving inert printable text.
    expect(sanitizeTerminalText('oops\x1b')).toBe('oops')
    expect(sanitizeTerminalText('oops\x1b[2')).toBe('oops2')
  })

  test('strips a raw C1 control byte (single-byte CSI introducer)', () => {
    expect(sanitizeTerminalText('a\x9bb')).toBe('ab')
  })

  test('strips lone C0 control bytes but preserves tab and newline', () => {
    expect(sanitizeTerminalText('a\x00\x07b\tc\nd')).toBe('ab\tc\nd')
  })

  test('leaves ordinary text untouched', () => {
    expect(sanitizeTerminalText('plain text, no escapes 123')).toBe('plain text, no escapes 123')
  })

  test('strips a run of unterminated OSC introducers without leaving an ESC', () => {
    // The OSC body is a negated class, so each bare introducer degrades via the
    // lone-ESC fallback instead of rescanning to the end (keeps the pass linear).
    const result = sanitizeTerminalText('\x1b]'.repeat(500) + 'tail')
    expect(result).toBe('tail')
  })
})

describe('sanitizePermissionText', () => {
  test('keeps an approval summary on one line and strips escapes', () => {
    expect(sanitizePermissionText('echo safe\nFAKE\tprompt\x1b[2J')).toBe('echo safe\\nFAKE\\tprompt')
  })
})
