/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import {
  artifactCsp,
  artifactRequest,
  formatHarnessError,
  parseHarnessMessage,
  wrapArtifactHtml,
  wrapArtifactPreviewHtml,
} from './harness'

describe('wrapArtifactHtml', () => {
  it('injects the policy and harness before the agent content, after the doctype', () => {
    const html = '<!doctype html><html><head><title>T</title></head><body>x</body></html>'
    const wrapped = wrapArtifactHtml(html, 'nonce-1')
    expect(wrapped).toContain('"nonce-1"')
    expect(wrapped.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"')).toBe(true)
    // The harness must precede the agent's own content so it wins the listener race.
    expect(wrapped.indexOf('postMessage')).toBeLessThan(wrapped.indexOf('<title>'))
    expect(wrapped.indexOf('postMessage')).toBeLessThan(wrapped.indexOf('<html>'))
  })

  it('keeps a leading comment ahead of the doctype so the document does not fall into quirks mode', () => {
    const wrapped = wrapArtifactHtml('<!-- made by a model -->\n<!DOCTYPE html><p>x</p>', 'n')
    expect(wrapped.startsWith('<!-- made by a model -->\n<!DOCTYPE html><meta')).toBe(true)
  })

  it.each([
    [
      'a script ahead of <head>',
      '<html><script>window.ran = 1</script><head></head><body></body></html>',
      '<script>window.ran',
    ],
    ['a <head> hidden in a comment', '<!--<head>--><script>window.ran = 1</script>', '<script>window.ran'],
    ['a <head> hidden in a textarea', '<textarea hidden><head></textarea><script>window.ran = 1</script>', '<textarea'],
    ['an abruptly closed comment', '<!--><script>window.ran = 1</script>-->', '<script>window.ran'],
    ['a comment closed with --!>', '<!-- x --!><script>window.ran = 1</script>', '<script>window.ran'],
  ])('puts the policy before %s', (_name, html, agentContent) => {
    const wrapped = wrapArtifactHtml(html, 'n')
    expect(wrapped.indexOf(artifactCsp)).toBeGreaterThanOrEqual(0)
    expect(wrapped.indexOf(artifactCsp)).toBeLessThan(wrapped.indexOf(agentContent))
    expect(wrapped.indexOf('postMessage')).toBeLessThan(wrapped.indexOf(agentContent))
  })

  it('does not treat a header element as the start of the document', () => {
    const wrapped = wrapArtifactHtml('<!doctype html><html><body><header>hi</header></body></html>', 'n')
    expect(wrapped.indexOf('postMessage')).toBeLessThan(wrapped.indexOf('<body>'))
  })

  it('injects after the doctype when there is no <html>/<head>', () => {
    const wrapped = wrapArtifactHtml('<!doctype html><p>hi</p>', 'n')
    expect(wrapped.toLowerCase().indexOf('<!doctype')).toBe(0)
    expect(wrapped.indexOf('postMessage')).toBeLessThan(wrapped.indexOf('<p>'))
  })

  it('prepends the harness for a bare fragment', () => {
    const wrapped = wrapArtifactHtml('<div>hi</div>', 'n')
    expect(wrapped.indexOf('postMessage')).toBeLessThan(wrapped.indexOf('<div>'))
  })

  it('injects the offline CSP meta tag into every artifact', () => {
    expect(artifactCsp).toContain("default-src 'none'")
    const wrapped = wrapArtifactHtml('<div>hi</div>', 'n')
    expect(wrapped).toContain('http-equiv="Content-Security-Policy"')
    expect(wrapped).toContain(artifactCsp)
  })

  it('injects the CSP but NOT the harness for the scripts-off streaming preview', () => {
    const wrapped = wrapArtifactPreviewHtml('<!doctype html><html><head></head><body>x</body></html>')
    expect(wrapped).toContain('http-equiv="Content-Security-Policy"')
    expect(wrapped).not.toContain('postMessage')
  })
})

describe('formatHarnessError', () => {
  it.each([
    ['exception', 'Uncaught error'],
    ['unhandled-rejection', 'Unhandled promise rejection'],
    ['handler', 'Error answering a host request'],
  ] as const)('labels %s', (reason, label) => {
    const line = formatHarnessError({
      artifactNonce: 'n',
      type: 'artifact-error',
      reason,
      detail: 'boom',
    })

    expect(line).toBe(`${label}: boom`)
  })
})

describe('parseHarnessMessage', () => {
  const nonce = 'nonce-1'
  const ready = { artifactNonce: 'nonce-1', type: 'artifact-ready' as const }

  it('accepts a message with the matching nonce', () => {
    expect(parseHarnessMessage(ready, nonce)).toEqual(ready)
  })

  it('rejects a message with a mismatched nonce', () => {
    const other = { artifactNonce: 'other', type: 'artifact-ready' as const }
    expect(parseHarnessMessage(other, nonce)).toBeNull()
  })

  it('rejects a non-harness message', () => {
    expect(parseHarnessMessage(undefined, nonce)).toBeNull()
  })

  it('clamps oversized diagnostics while preserving the error', () => {
    const data = { artifactNonce: nonce, type: 'artifact-error', reason: 'exception', detail: 'x'.repeat(2_001) }
    const parsed = parseHarnessMessage(data, nonce)
    expect(parsed?.type).toBe('artifact-error')
    expect(parsed?.type === 'artifact-error' && parsed.detail).toHaveLength(2_000)
  })

  it('rejects non-finite heights and non-integer reply ids', () => {
    for (const data of [
      { artifactNonce: nonce, type: 'artifact-height', height: Infinity },
      { artifactNonce: nonce, type: 'artifact-reply', id: 1.5, result: null },
    ]) {
      expect(parseHarnessMessage(data, nonce)).toBeNull()
    }
  })

  it('accepts a correlated generic reply without assuming its method-specific result shape', () => {
    const data = {
      artifactNonce: nonce,
      type: 'artifact-reply' as const,
      id: 4,
      result: { documentId: 'document', elements: [] },
    }
    expect(parseHarnessMessage(data, nonce)).toEqual(data)
  })

  it('rejects an unknown message type rather than passing it through', () => {
    const unknown = { artifactNonce: nonce, type: 'artifact-something-else' }

    expect(parseHarnessMessage(unknown, nonce)).toBeNull()
  })
})

/**
 * Correlation, timeouts and always-settling now live in the shared request
 * registry and are tested there — what stays here is the envelope this surface
 * puts on the wire.
 */
describe('artifactRequest', () => {
  it('stamps the render nonce so another render cannot answer', () => {
    expect(artifactRequest('nonce-1', 7, 'page/action', { type: 'click', x: 1, y: 2 })).toEqual({
      artifactNonce: 'nonce-1',
      type: 'artifact-request',
      id: 7,
      method: 'page/action',
      params: { type: 'click', x: 1, y: 2 },
    })
  })
})
