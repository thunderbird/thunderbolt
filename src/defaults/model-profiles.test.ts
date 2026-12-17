/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import type { ModelProfile } from '@/types'
import { defaultModels } from '@shared/defaults/models'
import { defaultModelProfiles, defaultModelProfilesVersion, hashModelProfile } from './model-profiles'

const createStubProfile = (overrides: Partial<ModelProfile> = {}): ModelProfile => ({
  modelId: 'test-model',
  temperature: 0.2,
  maxSteps: 20,
  maxAttempts: 2,
  nudgeThreshold: 6,
  useSystemMessageModeDeveloper: 0,
  toolsOverride: null,
  linkPreviewsOverride: null,
  chatModeAddendum: null,
  searchModeAddendum: null,
  researchModeAddendum: null,
  citationReinforcementEnabled: 0,
  citationReinforcementPrompt: null,
  nudgeFinalStep: null,
  nudgePreventive: null,
  nudgeRetry: null,
  nudgeSearchFinalStep: null,
  nudgeSearchPreventive: null,
  nudgeSearchRetry: null,
  providerOptions: null,
  defaultHash: null,
  deletedAt: null,
  userId: null,
  ...overrides,
})

describe('hashModelProfile', () => {
  test('produces deterministic hashes', () => {
    const profile = createStubProfile()
    expect(hashModelProfile(profile)).toBe(hashModelProfile(profile))
  })

  test('changes when temperature changes', () => {
    const a = createStubProfile({ temperature: 0.2 })
    const b = createStubProfile({ temperature: 0.3 })
    expect(hashModelProfile(a)).not.toBe(hashModelProfile(b))
  })

  test('changes when deletedAt changes', () => {
    const a = createStubProfile({ deletedAt: null })
    const b = createStubProfile({ deletedAt: '2024-01-01T00:00:00.000Z' })
    expect(hashModelProfile(a)).not.toBe(hashModelProfile(b))
  })

  test('does not change when modelId changes', () => {
    const a = createStubProfile({ modelId: 'model-a' })
    const b = createStubProfile({ modelId: 'model-b' })
    expect(hashModelProfile(a)).toBe(hashModelProfile(b))
  })

  test('does not change when defaultHash changes', () => {
    const a = createStubProfile({ defaultHash: 'hash-a' })
    const b = createStubProfile({ defaultHash: 'hash-b' })
    expect(hashModelProfile(a)).toBe(hashModelProfile(b))
  })

  test('changes when toolsOverride changes', () => {
    const a = createStubProfile({ toolsOverride: null })
    const b = createStubProfile({ toolsOverride: 'custom override' })
    expect(hashModelProfile(a)).not.toBe(hashModelProfile(b))
  })

  test('changes when providerOptions changes', () => {
    const a = createStubProfile({ providerOptions: null })
    const b = createStubProfile({ providerOptions: { systemMessageMode: 'developer' } })
    expect(hashModelProfile(a)).not.toBe(hashModelProfile(b))
  })
})

describe('defaultModelProfiles', () => {
  test('each profile has a non-null modelId', () => {
    for (const profile of defaultModelProfiles) {
      expect(profile.modelId).toBeTruthy()
    }
  })

  test('profile set pairs 1:1 with the default model set', () => {
    // Catches wiring bugs — a profile pointing at a removed/renamed model, or a
    // model shipped without its profile — without needing a manual count bump
    // every time the lineup changes.
    const modelIds = new Set(defaultModels.map((m) => m.id))
    const profileModelIds = new Set(defaultModelProfiles.map((p) => p.modelId))
    expect(profileModelIds).toEqual(modelIds)
  })
})

const expectedSnapshot = {
  version: 1,
  hash: '0:019af08a-c27b-7074-8aac-95315d1ef3fd:-h76a67|1:01a06dd7-67ee-75be-b957-2b746271c49d:-fnc8qa|2:019e7580-2b0e-719c-a43f-d2b56e7f31b4:garvp9|3:01a20a11-f788-72b9-910e-f1bbdf4d5e93:-hz9mcj',
}

describe('defaultModelProfiles version snapshot', () => {
  test('version and content are in sync: bump defaultModelProfilesVersion with any profile change', () => {
    expect({
      version: defaultModelProfilesVersion,
      hash: defaultModelProfiles.map((p, i) => `${i}:${p.modelId}:${hashModelProfile(p)}`).join('|'),
    }).toEqual(expectedSnapshot)
  })
})
