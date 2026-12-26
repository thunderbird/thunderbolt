/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { beforeEach, describe, expect, it } from 'bun:test'
import { mcpRemoteStorageKey, useMcpRemoteStore } from './mcp-remote-store'

const store = () => useMcpRemoteStore.getState()

beforeEach(() => store().clear())

describe('mcp remote store', () => {
  it('generates a 64-hex secret once on enable and keeps it when disabled', () => {
    store().setEnabled(true)
    const secret = store().secretKeyHex
    expect(secret).toMatch(/^[0-9a-f]{64}$/)
    store().setEnabled(false)
    expect(store().secretKeyHex).toBe(secret)
    store().setEnabled(true)
    expect(store().secretKeyHex).toBe(secret)
  })

  it('dedupes approvals and removes on revoke', () => {
    store().approve('a')
    store().approve('a')
    store().approve('b')
    expect(store().approvedNodes).toEqual(['a', 'b'])
    store().revoke('a')
    expect(store().approvedNodes).toEqual(['b'])
  })

  it('resetKey changes the secret and clears the ticket', () => {
    store().setEnabled(true)
    store().setTicket('t')
    const secret = store().secretKeyHex
    store().resetKey()
    expect(store().secretKeyHex).toMatch(/^[0-9a-f]{64}$/)
    expect(store().secretKeyHex).not.toBe(secret)
    expect(store().ticket).toBeNull()
  })

  it('clear wipes everything', () => {
    store().setEnabled(true)
    store().approve('a')
    store().setTicket('t')
    store().clear()
    expect(store()).toMatchObject({ enabled: false, secretKeyHex: null, approvedNodes: [], ticket: null })
  })
})

/** Simulates another tab persisting a change this tab has not yet received a storage event for. */
const persistFromOtherTab = (change: Record<string, unknown>) => {
  const snapshot = JSON.parse(localStorage.getItem(mcpRemoteStorageKey)!)
  localStorage.setItem(mcpRemoteStorageKey, JSON.stringify({ ...snapshot, state: { ...snapshot.state, ...change } }))
}
const persisted = () => JSON.parse(localStorage.getItem(mcpRemoteStorageKey)!).state

describe('mcp remote store across tabs', () => {
  beforeEach(() => {
    store().setEnabled(true)
    store().approve('a')
    store().setTicket('t1')
  })

  it('a ticket write does not undo a revoke or disable from another tab', () => {
    persistFromOtherTab({ approvedNodes: [], enabled: false })
    store().setTicket('t2')
    expect(persisted()).toMatchObject({ approvedNodes: [], enabled: false, ticket: 't2' })
    expect(store()).toMatchObject({ approvedNodes: [], enabled: false, ticket: 't2' })
  })

  it('a stale approve keeps another tab revoke', () => {
    store().approve('b')
    persistFromOtherTab({ approvedNodes: ['b'] })
    store().approve('c')
    expect(persisted().approvedNodes).toEqual(['b', 'c'])
    expect(store().approvedNodes).toEqual(['b', 'c'])
  })

  it('a stale enable keeps another tab revoke', () => {
    persistFromOtherTab({ enabled: false, approvedNodes: [] })
    store().setEnabled(true)
    expect(persisted()).toMatchObject({ enabled: true, approvedNodes: [] })
  })

  it('a stale revoke keeps another tab disable and approval', () => {
    persistFromOtherTab({ enabled: false, approvedNodes: ['a', 'b'] })
    store().revoke('a')
    expect(persisted()).toMatchObject({ enabled: false, approvedNodes: ['b'] })
  })

  it('a stale disable keeps another tab revoke', () => {
    persistFromOtherTab({ approvedNodes: [] })
    store().setEnabled(false)
    expect(persisted()).toMatchObject({ enabled: false, approvedNodes: [] })
  })

  it('a stale reset keeps another tab revoke and disable', () => {
    persistFromOtherTab({ enabled: false, approvedNodes: [] })
    store().resetKey()
    expect(persisted()).toMatchObject({ enabled: false, approvedNodes: [], ticket: null })
  })

  it('a stale enable and approve keep another tab key reset', () => {
    const newKey = 'f'.repeat(64)
    persistFromOtherTab({ secretKeyHex: newKey, ticket: null })
    store().setEnabled(true)
    store().approve('z')
    expect(persisted()).toMatchObject({ secretKeyHex: newKey, ticket: null })
    expect(store().secretKeyHex).toBe(newKey)
  })
})
