/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { mcpServerFormGates, urlEnterAction } from './mcp-server-form-gates'

type Form = Parameters<typeof mcpServerFormGates>[0]

const form = (overrides: Partial<Form> = {}): Form => ({
  url: 'https://mcp.example.com/mcp',
  isIroh: false,
  resolveServerName: () => 'example',
  hasConnectionEdits: true,
  isClearingBearerOnly: false,
  isOAuthEdit: false,
  testResult: { kind: 'idle' },
  editingServerId: null,
  ...overrides,
})

const enter = (overrides: Partial<Form> = {}) => {
  const value = form(overrides)
  return urlEnterAction(value, mcpServerFormGates(value))
}

describe('mcpServerFormGates', () => {
  it('is ready to test and save a valid URL', () => {
    expect(mcpServerFormGates(form())).toMatchObject({ isUrlReady: true, isSaveReady: true, isEditProbeWaived: false })
  })

  it('refuses an empty or invalid URL', () => {
    expect(mcpServerFormGates(form({ url: '' }))).toMatchObject({ urlValidation: null, isUrlReady: false })
    const invalid = mcpServerFormGates(form({ url: 'not a url' }))
    expect(invalid.urlValidation?.ok).toBe(false)
    expect(invalid).toMatchObject({ isUrlReady: false, isSaveReady: false })
  })

  it('saves an iroh target once it has a name, without a URL check or a probe', () => {
    expect(mcpServerFormGates(form({ isIroh: true, url: 'node-id' }))).toMatchObject({
      urlValidation: null,
      isSaveReady: true,
      isEditProbeWaived: true,
    })
    expect(mcpServerFormGates(form({ isIroh: true, resolveServerName: () => '' })).isSaveReady).toBe(false)
  })

  it('waives the probe for an edit that leaves the connection alone, clears a bearer, or keeps OAuth', () => {
    for (const overrides of [{ hasConnectionEdits: false }, { isClearingBearerOnly: true }, { isOAuthEdit: true }]) {
      expect(mcpServerFormGates(form(overrides)).isEditProbeWaived).toBe(true)
    }
  })
})

describe('urlEnterAction', () => {
  it('adds an iroh target at once', () => {
    expect(enter({ isIroh: true, url: 'node-id' })).toBe('add')
  })

  it('saves an edit whose probe is waived', () => {
    expect(enter({ editingServerId: 'id', hasConnectionEdits: false })).toBe('update')
  })

  it('tests an untested URL', () => {
    expect(enter()).toBe('test')
  })

  it('adds or saves after a passing test', () => {
    expect(enter({ testResult: { kind: 'success', tools: [] } })).toBe('add')
    expect(enter({ editingServerId: 'id', testResult: { kind: 'success', tools: [] } })).toBe('update')
  })

  it('adds and authorizes a server that needs OAuth, but only when adding', () => {
    expect(enter({ testResult: { kind: 'needs-oauth' } })).toBe('add-and-authorize')
    expect(enter({ editingServerId: 'id', testResult: { kind: 'needs-oauth' } })).toBeNull()
  })

  it('does nothing for a failed test or an invalid URL', () => {
    expect(enter({ testResult: { kind: 'error' } })).toBeNull()
    expect(enter({ url: 'not a url' })).toBeNull()
  })
})
