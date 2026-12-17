/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { beforeEach, describe, expect, it } from 'bun:test'
import { wrapArtifactHtml } from '@/artifacts/harness'
import { artifactCsp } from '@/artifacts/harness-protocol'
import { clampArtifactHeight, maxArtifactHeightPx, minArtifactHeightPx } from '@/artifacts/constants'

import { applyArtifactMetrics, maxNativeArtifactBytes, nativeArtifactDocument } from './native-artifact'
import { usePageStore } from './page-store'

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

describe('native artifact size policy', () => {
  it('keeps every Rust command cap at what the frontend will send', async () => {
    for (const path of ['../../src-tauri/src/browser.rs', '../../src-tauri/tauri-plugin-pages/src/lib.rs']) {
      const rust = await Bun.file(new URL(path, import.meta.url)).text()
      const cap = Number(/MAX_ARTIFACT_HTML_BYTES: usize = ([\d_]+)/.exec(rust)?.[1].replaceAll('_', ''))
      expect(cap).toBe(maxNativeArtifactBytes)
    }
  })
})

describe('clampArtifactHeight', () => {
  it('bounds a document-reported height', () => {
    expect(clampArtifactHeight(0)).toBe(minArtifactHeightPx)
    expect(clampArtifactHeight(1e9)).toBe(maxArtifactHeightPx)
    expect(clampArtifactHeight(512.4)).toBe(512)
  })
})

describe('applyArtifactMetrics', () => {
  beforeEach(() => usePageStore.setState({ sessions: [], activeId: null }))

  it('marks the page painted and sizes it in one update, so the card never passes through the placeholder height', () => {
    const id = usePageStore
      .getState()
      .ensure({ id: 'page', title: 'Page', source: { kind: 'html', html: '<p>hi</p>' } }, { presentation: 'inline' })
    const states: Array<{ painted: boolean; height: number }> = []
    const unsubscribe = usePageStore.subscribe((state) => {
      const session = state.sessions[0]
      states.push({ painted: session.painted, height: session.height })
    })
    applyArtifactMetrics(id, { height: 487, error: null }, true)
    unsubscribe()
    expect(states).toEqual([{ painted: true, height: 487 }])
  })

  it('keeps the placeholder height while the document has not laid out', () => {
    const id = usePageStore
      .getState()
      .ensure({ id: 'page', title: 'Page', source: { kind: 'html', html: '<p>hi</p>' } }, { presentation: 'inline' })
    applyArtifactMetrics(id, { height: 0, error: null }, true)
    expect(usePageStore.getState().sessions[0]).toMatchObject({ painted: true, height: 400 })
  })
})
