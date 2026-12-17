/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { wrapArtifactHtml } from '@/artifacts/harness'
import { artifactCsp } from '@/artifacts/harness-protocol'
import { clampArtifactHeight, maxArtifactHeightPx, minArtifactHeightPx } from '@/artifacts/constants'

import { maxNativeArtifactBytes, nativeArtifactDocument } from './native-artifact'

describe('nativeArtifactDocument', () => {
  it('renders exactly the document verification ran, offline CSP included', () => {
    const html = '<html><head></head><body><p>hi</p></body></html>'
    const document = nativeArtifactDocument(html, 'nonce')
    expect(document).toBe(wrapArtifactHtml(html, 'nonce'))
    expect(document).toContain(artifactCsp)
  })

  it('hands a document too large for a data URL back to the iframe', () => {
    expect(nativeArtifactDocument('x'.repeat(maxNativeArtifactBytes), 'nonce')).toBeNull()
  })
})

describe('desktop native artifact policy', () => {
  it('keeps the Rust command cap above what the frontend will send', async () => {
    const rust = await Bun.file(new URL('../../src-tauri/src/browser.rs', import.meta.url)).text()
    const cap = Number(/MAX_ARTIFACT_HTML_BYTES: usize = ([\d_]+)/.exec(rust)?.[1].replaceAll('_', ''))
    expect(cap).toBeGreaterThanOrEqual(maxNativeArtifactBytes)
  })
})

describe('clampArtifactHeight', () => {
  it('bounds a document-reported height', () => {
    expect(clampArtifactHeight(0)).toBe(minArtifactHeightPx)
    expect(clampArtifactHeight(1e9)).toBe(maxArtifactHeightPx)
    expect(clampArtifactHeight(512.4)).toBe(512)
  })
})
