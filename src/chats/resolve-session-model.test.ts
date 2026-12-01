/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { builtInAgent } from '@/defaults/agents'
import { createMockModel } from '@/test-utils/chat-store-mocks'
import type { Agent } from '@/types/acp'
import { beforeEach, afterEach, describe, expect, it } from 'bun:test'
import { resolveSessionModel } from './resolve-session-model'
import { useLocalSettingsStore } from '@/stores/local-settings-store'

const confidential = createMockModel({ id: 'confidential', provider: 'tinfoil', isSystem: 1, isConfidential: 1 })
const missingKey = createMockModel({ id: 'missing-key', provider: 'openai', apiKey: null })
const standard = createMockModel({ id: 'standard', provider: 'thunderbolt' })
const models = [confidential, missingKey, standard]

describe('resolveSessionModel', () => {
  let previous: ReturnType<typeof useLocalSettingsStore.getState>
  beforeEach(() => {
    previous = useLocalSettingsStore.getState()
    useLocalSettingsStore.setState({ cloudUrl: 'https://cloud.example.com/v1', localMode: false })
  })
  afterEach(() => useLocalSettingsStore.setState(previous))

  it('refreshes selected credentials from the current model list', () => {
    const refreshed = { ...standard, apiKey: 'rotated' }
    expect(resolveSessionModel(builtInAgent, standard, [refreshed])).toBe(refreshed)
  })

  it('replaces a removed model or one missing credentials with a usable model', () => {
    expect(resolveSessionModel(builtInAgent, missingKey, models)).toBe(confidential)
    expect(resolveSessionModel(builtInAgent, confidential, [standard])).toBe(standard)
  })

  it('does not select disabled or deleted candidates', () => {
    const disabled = { ...standard, id: 'disabled', enabled: 0 }
    const deleted = { ...standard, id: 'deleted', deletedAt: '2026-01-01' }
    expect(resolveSessionModel(builtInAgent, missingKey, [disabled, deleted, standard])).toBe(standard)
  })

  it('retains a placeholder when no model is usable so setup can be shown', () => {
    expect(resolveSessionModel(builtInAgent, standard, [])).toBe(standard)
  })

  it('replaces a managed selection with an own-key model when no server is connected', () => {
    useLocalSettingsStore.setState({ cloudUrl: '' })
    const local = createMockModel({
      provider: 'custom',
      isSystem: 0,
      isConfidential: 0,
      url: 'http://localhost:11434/v1',
    })
    expect(resolveSessionModel(builtInAgent, standard, [standard, local])).toBe(local)
  })

  it('leaves the model alone for an agent that does not use it', () => {
    const hostedAgent: Agent = { ...builtInAgent, id: 'hosted-agent', type: 'managed-http', transport: 'http' }
    expect(resolveSessionModel(hostedAgent, confidential, models).id).toBe(confidential.id)
  })

  it('retains the available selected model', () => {
    expect(resolveSessionModel(builtInAgent, confidential, models).id).toBe(confidential.id)
  })

  it('keeps a gone org model on its placeholder, never moving it to a local or another org model', () => {
    const placeholder = createMockModel({ id: 'org:gone', provider: 'thunderbolt', enabled: 0 })
    const other = createMockModel({ id: 'org:other', provider: 'thunderbolt' })
    expect(resolveSessionModel(builtInAgent, placeholder, [standard, other])).toBe(placeholder)
  })

  it('turns an org model removed while the chat is open into its placeholder', () => {
    const removed = createMockModel({ id: 'org:removed', name: 'Removed', provider: 'thunderbolt' })
    const resolved = resolveSessionModel(builtInAgent, removed, [standard])
    expect(resolved).toMatchObject({ id: 'org:removed', enabled: 0 })
    // Resolved again, the placeholder is kept as it is.
    expect(resolveSessionModel(builtInAgent, resolved, [standard])).toBe(resolved)
  })

  it('refreshes an org model that is still there', () => {
    const team = createMockModel({ id: 'org:team', provider: 'thunderbolt' })
    const refreshed = { ...team, name: 'Renamed' }
    expect(resolveSessionModel(builtInAgent, team, [standard, refreshed])).toBe(refreshed)
  })

  it('falls back from an unready local model only to another local model, never to an org model', () => {
    const team = createMockModel({ id: 'org:team', provider: 'thunderbolt' })
    expect(resolveSessionModel(builtInAgent, missingKey, [team, standard])).toBe(standard)
    expect(resolveSessionModel(builtInAgent, missingKey, [team])).toBe(missingKey)
  })

  it('keeps a listed org model that is not ready here, named, rather than a placeholder', () => {
    const team = createMockModel({ id: 'org:team', name: 'Team model', provider: 'thunderbolt' })
    expect(resolveSessionModel(builtInAgent, team, [{ ...team, enabled: 0 }, confidential])).toBe(team)
  })
})
