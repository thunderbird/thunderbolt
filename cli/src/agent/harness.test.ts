/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import type { SkillDefinition } from '../../../shared/agent-core/skills.ts'
import { InMemorySessionRepo } from '@earendil-works/pi-agent-core'
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { noopBindingLifecycle, type PreparedPiBinding } from '../provider-runtime/types.ts'
import type { HarnessConfig } from './types.ts'
import { createHarnessRuntime, createHarnessTools } from './harness.ts'

describe('createHarnessTools', () => {
  test('registers webfetch for local REPL and ACP workspace harnesses', () => {
    expect(createHarnessTools({ cwd: '/work' }).map((tool) => tool.name)).toEqual([
      'bash',
      'read',
      'write',
      'edit',
      'webfetch',
    ])
    expect(createHarnessTools({ cwd: '/work', workspaceRoot: '/work' }).map((tool) => tool.name)).toEqual([
      'read',
      'write',
      'edit',
      'webfetch',
    ])
  })

  test('registers skill tool only when a skills getter is provided, even while empty', () => {
    const skills: SkillDefinition[] = [
      { name: 'daily-brief', description: 'Build a daily rundown.', instruction: 'Gather current details.' },
    ]

    expect(createHarnessTools({ cwd: '/work' }).map((tool) => tool.name)).not.toContain('skill')
    expect(createHarnessTools({ cwd: '/work', skills: () => skills }).map((tool) => tool.name)).toContain('skill')
    expect(createHarnessTools({ cwd: '/work', skills: () => [] }).map((tool) => tool.name)).toContain('skill')
  })
})

describe('createHarnessRuntime saved effort', () => {
  test.each([
    ['high', 'high'],
    ['off', 'none'],
    ['minimal', 'low'],
    ['unsupported-legacy-level', 'high'],
  ] as const)('restores saved %s as effective %s before initialization', async (saved, expected) => {
    const session = await new InMemorySessionRepo().create({})
    await session.appendThinkingLevelChange('medium')
    await session.appendThinkingLevelChange(saved)
    const faux = fauxProvider({ models: [{ id: 'saved-effort', reasoning: true }] })
    const binding: PreparedPiBinding = {
      ...noopBindingLifecycle,
      providerId: faux.provider.id,
      wireModel: 'saved-effort',
      persistsCredentialStatus: false,
      piModel: { ...faux.getModel(), thinkingLevelMap: { off: 'none', minimal: 'low' } },
      install: (models) => models.setProvider(faux.provider),
    }
    const runtime = await createHarnessRuntime({ cwd: process.cwd(), thinking: 'high' }, binding, session)
    try {
      expect(runtime.reasoning.current()).toBe(expected)
      expect(
        (await session.getBranch())
          .filter((entry) => entry.type === 'thinking_level_change')
          .map((entry) => entry.thinkingLevel),
      ).toContain(saved)
    } finally {
      await runtime.dispose()
    }
  })
})

describe('createHarnessRuntime skills', () => {
  const marker = (name: string) => `INSTRUCTION-${name}`
  const library: SkillDefinition[] = ['a', 'b'].map((name) => ({
    name,
    description: `Skill ${name}.`,
    instruction: marker(name),
  }))
  const resolveSkillToken = (slug: string) => library.find((skill) => skill.name === slug) ?? null

  const open = async (config: Partial<HarnessConfig>) => {
    const faux = fauxProvider({ models: [{ id: 'skills' }] })
    const systemPrompts: string[] = []
    const record = (final: string) => (context: { systemPrompt?: string }) => {
      systemPrompts.push(context.systemPrompt ?? '')
      return fauxAssistantMessage(final)
    }
    const binding: PreparedPiBinding = {
      ...noopBindingLifecycle,
      providerId: faux.provider.id,
      wireModel: 'skills',
      persistsCredentialStatus: false,
      piModel: faux.getModel(),
      install: (models) => models.setProvider(faux.provider),
    }
    const session = await new InMemorySessionRepo().create({})
    const runtime = await createHarnessRuntime({ cwd: process.cwd(), thinking: 'off', ...config }, binding, session)
    return { faux, runtime, session, systemPrompts, record }
  }

  test('expands each unique resolved token once, in order, and keeps the stored text verbatim', async () => {
    const { faux, runtime, session, systemPrompts, record } = await open({
      skills: () => library,
      resolveSkillToken,
    })
    try {
      faux.setResponses([record('done')])
      await runtime.prompt('/a /a /b /unknown please')

      expect(systemPrompts).toHaveLength(1)
      const prompt = systemPrompts[0]
      expect(prompt.indexOf(marker('a'))).toBeGreaterThan(-1)
      expect(prompt.indexOf(marker('b'))).toBeGreaterThan(prompt.indexOf(marker('a')))
      expect(prompt.split(marker('a'))).toHaveLength(2)
      expect(prompt.split(marker('b'))).toHaveLength(2)
      expect(JSON.stringify(await session.getBranch())).toContain('/a /a /b /unknown please')
    } finally {
      await runtime.dispose()
    }
  })

  test('keeps the instruction after a tool call in the same run and drops it on the next prompt', async () => {
    const { faux, runtime, systemPrompts, record } = await open({ skills: () => library, resolveSkillToken })
    try {
      faux.setResponses([
        (context) => {
          systemPrompts.push(context.systemPrompt ?? '')
          return fauxAssistantMessage([fauxToolCall('skill', { name: 'b' })])
        },
        record('done'),
        record('again'),
      ])
      await runtime.prompt('/a go')
      await runtime.prompt('no token now')

      expect(systemPrompts).toHaveLength(3)
      expect(systemPrompts[0]).toContain(marker('a'))
      expect(systemPrompts[1]).toContain(marker('a'))
      expect(systemPrompts[2]).not.toContain(marker('a'))
    } finally {
      await runtime.dispose()
    }
  })

  test.each([
    ['no resolver', { skills: () => library }, '/a go'],
    ['no tokens', { skills: () => library, resolveSkillToken }, 'go'],
    ['a name the resolver rejects', { skills: () => library, resolveSkillToken: () => null }, '/a go'],
  ] as const)('appends nothing with %s', async (_label, config, text) => {
    const { faux, runtime, systemPrompts, record } = await open(config)
    try {
      faux.setResponses([record('done')])
      await runtime.prompt(text)
      expect(systemPrompts[0]).not.toContain('INSTRUCTION-')
    } finally {
      await runtime.dispose()
    }
  })

  test('the prompt listing follows the getter between turns', async () => {
    let current: SkillDefinition[] = []
    const { faux, runtime, systemPrompts, record } = await open({ skills: () => current })
    try {
      faux.setResponses([record('one'), record('two')])
      await runtime.prompt('first')
      current = library
      await runtime.prompt('second')

      expect(systemPrompts[0]).not.toContain('Skill a.')
      expect(systemPrompts[1]).toContain('Skill a.')
    } finally {
      await runtime.dispose()
    }
  })

  test('context usage counts the prompt as it grows with the library', async () => {
    let current: SkillDefinition[] = []
    const { runtime } = await open({ skills: () => current })
    try {
      const before = (await runtime.contextUsage()).used
      current = [{ name: 'big', description: 'Long skill. '.repeat(500), instruction: 'x' }]
      expect((await runtime.contextUsage()).used).toBeGreaterThan(before + 1000)
    } finally {
      await runtime.dispose()
    }
  })
})
