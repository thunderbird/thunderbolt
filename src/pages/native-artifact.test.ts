/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { beforeEach, describe, expect, it } from 'bun:test'
import { wrapArtifactHtml } from '@/artifacts/harness'
import { artifactCsp } from '@/artifacts/harness-protocol'
import { clampArtifactHeight, maxArtifactHeightPx, minArtifactHeightPx } from '@/artifacts/constants'

import {
  applyArtifactMetrics,
  maxNativeArtifactBytes,
  nativeArtifactDocument,
  nativeArtifactSessionId,
  shouldReadArtifact,
} from './native-artifact'
import { usePageStore } from './page-store'

describe('nativeArtifactDocument', () => {
  it('renders exactly the document verification ran, offline CSP included', () => {
    const html = '<html><head></head><body><p>hi</p></body></html>'
    const document = nativeArtifactDocument(html, 'nonce')
    expect(document).toBe(wrapArtifactHtml(html, 'nonce', nativeArtifactSessionId))
    expect(document).toContain(artifactCsp)
  })

  it('hands a document too large for a data URL back to the iframe', () => {
    expect(nativeArtifactDocument('x'.repeat(maxNativeArtifactBytes), 'nonce')).toBeNull()
  })
})

describe('shouldReadArtifact', () => {
  beforeEach(() => usePageStore.setState({ sessions: [], activeId: null }))

  it('reads a hidden artifact until it has been measured, then only while it is on screen', () => {
    const id = usePageStore
      .getState()
      .ensure({ id: 'p', title: 'P', source: { kind: 'html', html: '<p>hi</p>' } }, { presentation: 'inline' })
    expect(shouldReadArtifact(id, false)).toBe(true)
    usePageStore.getState().update(id, { painted: true })
    expect(shouldReadArtifact(id, false)).toBe(false)
    expect(shouldReadArtifact(id, true)).toBe(true)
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

  it('reveals the page only once a read agrees with the height the view has, following the reads until then', () => {
    const id = usePageStore
      .getState()
      .ensure({ id: 'page', title: 'Page', source: { kind: 'html', html: '<p>hi</p>' } }, { presentation: 'inline' })
    applyArtifactMetrics(id, { height: 1043, error: null }, true)
    expect(usePageStore.getState().sessions[0]).toMatchObject({ painted: false, height: 1043 })
    applyArtifactMetrics(id, { height: 449, error: null }, true)
    expect(usePageStore.getState().sessions[0]).toMatchObject({ painted: false, height: 449 })
    applyArtifactMetrics(id, { height: 449, error: null }, true)
    expect(usePageStore.getState().sessions[0]).toMatchObject({ painted: true, height: 449 })
  })

  it('opens the card after a bounded wait for a page whose height keeps growing, then keeps following it', () => {
    const id = usePageStore
      .getState()
      .ensure({ id: 'page', title: 'Page', source: { kind: 'html', html: '<p>hi</p>' } }, { presentation: 'inline' })
    for (let read = 1; read <= 5; read += 1) {
      applyArtifactMetrics(id, { height: 400 + read * 100, error: null }, true)
      expect(usePageStore.getState().sessions[0].painted).toBe(false)
    }
    applyArtifactMetrics(id, { height: 1000, error: null }, true)
    expect(usePageStore.getState().sessions[0]).toMatchObject({ painted: true, height: 1000 })
    applyArtifactMetrics(id, { height: 1100, error: null }, true)
    expect(usePageStore.getState().sessions[0]).toMatchObject({ painted: true, height: 1100 })
  })

  it('never shows the placeholder height once the page is revealed', () => {
    const id = usePageStore
      .getState()
      .ensure({ id: 'page', title: 'Page', source: { kind: 'html', html: '<p>hi</p>' } }, { presentation: 'inline' })
    applyArtifactMetrics(id, { height: 487, error: null }, true)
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
    applyArtifactMetrics(id, { height: 0, error: null }, true)
    expect(usePageStore.getState().sessions[0]).toMatchObject({ painted: true, height: 400 })
  })
})
