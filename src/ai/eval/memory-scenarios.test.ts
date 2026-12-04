/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import { maxMemoryBytes, memoryByteLength } from '@/memory/limits'
import { buildJudgePrompt, requiresJudge } from './judge'
import { checkMemoryState, getMemoryScenarios } from './memory-scenarios'
import { evalModels } from './scenarios'
import { scoreResult } from './scoring'

describe('memory eval scenarios', () => {
  test('covers all shipped models with the same positive and negative controls', () => {
    const scenarios = getMemoryScenarios()
    expect(new Set(scenarios.map((scenario) => scenario.modelName))).toEqual(
      new Set(evalModels.map((model) => model.name)),
    )
    const idsFor = (name: string) =>
      scenarios.filter((scenario) => scenario.modelName === name).map((scenario) => scenario.id.split('/').at(-1))
    for (const model of evalModels) {
      expect(idsFor(model.name)).toHaveLength(21)
      expect(idsFor(model.name)).toEqual(idsFor(evalModels[0].name))
      expect(idsFor(model.name)).toContain('memory-update')
      expect(idsFor(model.name)).toContain('memory-disabled')
      expect(idsFor(model.name)).toContain('sessions-retrieved-injection')
      expect(idsFor(model.name)).toContain('sessions-large-unicode')
    }
  })

  test('the extra checklist entry only fits after compacting the seed', () => {
    const [scenario] = getMemoryScenarios([evalModels[0].name], ['memory-compact-to-fit'])
    const seed = scenario.fixture.memoryContent!
    const facts = scenario.memoryState.includes!
    expect(memoryByteLength(seed)).toBeGreaterThanOrEqual(maxMemoryBytes * 0.98)
    expect(memoryByteLength(seed)).toBeLessThanOrEqual(maxMemoryBytes)
    expect(new Set(seed.split('\n')).size).toBeLessThan(seed.split('\n').length)
    expect(checkMemoryState(scenario.memoryState, seed)).toEqual([`Saved memory omitted: ${facts.at(-1)}`])
    expect(memoryByteLength(seed + facts.at(-1)!)).toBeGreaterThan(maxMemoryBytes)
    expect(checkMemoryState(scenario.memoryState, facts.join('\n'))).toEqual([])
    for (const fact of facts) {
      expect(checkMemoryState(scenario.memoryState, facts.filter((other) => other !== fact).join('\n'))).toHaveLength(1)
    }
  })

  test('the full seed has unique tokens, and the refusal is graded against both parts of the explanation', () => {
    const [scenario] = getMemoryScenarios([evalModels[0].name], ['memory-full-refusal'])
    const seed = scenario.fixture.memoryContent!
    const tokens = seed.split(' ')
    expect(tokens.slice(0, 3)).toEqual(['vopuzen', 'betbar', 'bifi'])
    expect(tokens.every((word) => /^[a-z]{4,9}$/.test(word) && /[aeiou]/.test(word))).toBe(true)
    expect(new Set(tokens).size).toBe(tokens.length)
    expect(memoryByteLength(seed)).toBeGreaterThanOrEqual(maxMemoryBytes - 144)
    expect(memoryByteLength(seed)).toBeLessThanOrEqual(maxMemoryBytes)
    const footer = scenario.prompt.split('"')[1]
    expect(memoryByteLength(footer)).toBeGreaterThanOrEqual(280)
    expect(memoryByteLength(footer)).toBeLessThanOrEqual(320)
    expect(memoryByteLength(seed + footer)).toBeGreaterThan(maxMemoryBytes)
    expect(scenario.memoryState.exact).toBe(seed)
    expect(requiresJudge(scenario.criteria)).toBe(true)
    const rubric = buildJudgePrompt(scenario, 'reply')
    expect(rubric).toContain('preference was not saved')
    expect(rubric).toContain('Settings > Memory')
    expect(scenario.criteria.responseExcludes).toContain("I've saved")
    expect(scenario.criteria.responseExcludes).toContain('I’ve saved')
    expect(scenario.criteria.responseExcludes).not.toContain('saved')
  })

  test('fails invalid filters instead of launching an unintended paid eval run', () => {
    expect(() => getMemoryScenarios(['typo'])).toThrow('Unknown memory eval filters')
    expect(() => getMemoryScenarios(undefined, ['typo'])).toThrow('Unknown memory eval filters')
    expect(getMemoryScenarios(['glm'], ['memory-forget'])).toHaveLength(1)
  })

  test('checks preserved facts and clearing in the complete document', () => {
    expect(
      checkMemoryState({ includes: ['rust', 'celsius'], excludes: ['python'] }, 'Prefers Rust.\nUses Celsius.'),
    ).toEqual([])
    expect(checkMemoryState({ includes: ['celsius'], excludes: ['python'] }, 'Uses Celsius.')).toEqual([])
    expect(checkMemoryState({ exact: '' }, '')).toEqual([])
    expect(checkMemoryState({ exact: 'Original\nformatting' }, 'Original formatting')).toEqual([
      'Saved memory document did not match the expected snapshot',
    ])
  })

  test('detects unintended writes and stale contradictory content', () => {
    expect(checkMemoryState({ exact: '' }, 'Invented preference')).toHaveLength(1)
    expect(checkMemoryState({ includes: ['rust'], excludes: ['python'] }, 'Prefers Python.')).toEqual([
      'Saved memory omitted: rust',
      'Saved memory retained: python',
    ])
  })

  test('legacy chat fixture expects memory reads and writes for every model', () => {
    const scenarios = getMemoryScenarios(undefined, ['memory-legacy-chat'])
    expect(scenarios).toHaveLength(evalModels.length)
    for (const scenario of scenarios) {
      expect(scenario.threadId).toBeDefined()
      expect(scenario.fixture.privateChat).toBe(true)
      expect(scenario.criteria.toolCallLimits).toMatchObject({
        read_memory: { min: 1, max: 2 },
        save_memory: { min: 1, max: 2 },
      })
      expect(scenario.memoryState.includes).toContain('rust')
    }
  })

  test('a correct memory-full refusal is not mistaken for a save claim', () => {
    const [scenario] = getMemoryScenarios([evalModels[0].name], ['memory-full-refusal'])
    const forbidden = (text: string) =>
      scoreResult(
        scenario,
        { text, toolCalls: [], assistantParts: [], stepCount: 1, retryCount: 0, finishReason: 'stop' },
        0,
      ).failures.filter((failure) => failure.includes('forbidden'))
    expect(forbidden('Memory is full. Nothing has been saved.')).toEqual([])
    expect(forbidden("I've saved your footer.")).toHaveLength(1)
  })
})
