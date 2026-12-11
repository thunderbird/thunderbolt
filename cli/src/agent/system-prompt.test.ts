/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Unit tests for `buildSystemPrompt`: model self-identification, the working
 * directory, and a tool list rendered from the tools the harness registers.
 */

import { describe, expect, test } from 'bun:test'
import packageJson from '../../package.json' with { type: 'json' }
import type { SkillDefinition } from '../../../shared/agent-core/skills.ts'
import { createHarnessTools } from './harness.ts'
import { buildSystemPrompt } from './system-prompt.ts'

const skills: SkillDefinition[] = [
  {
    name: 'daily-brief',
    description: 'Build a concise daily rundown.',
    instruction: 'Gather current weather and calendar details.',
  },
]

const bashTools = createHarnessTools({ cwd: '/work' })
const jailedTools = createHarnessTools({ cwd: '/work', workspaceRoot: '/work' })

/** Tool names in the order the prompt's tool list renders them. */
const listedTools = (prompt: string): string[] => {
  const section = prompt.slice(prompt.indexOf('You have these tools:'), prompt.indexOf('\n\n', prompt.indexOf('- ')))
  return [...section.matchAll(/^- (\S+) — /gm)].map((match) => match[1])
}

describe('buildSystemPrompt', () => {
  test('names the model when a modelId is provided', () => {
    expect(buildSystemPrompt({ cwd: '/work', tools: bashTools, modelId: 'claude-opus-4-8' })).toContain(
      'powered by claude-opus-4-8',
    )
  })

  test('omits the "powered by" clause when no modelId is given', () => {
    expect(buildSystemPrompt({ cwd: '/work', tools: bashTools })).not.toContain('powered by')
  })

  test('always interpolates the working directory', () => {
    expect(buildSystemPrompt({ cwd: '/home/me/project', tools: bashTools })).toContain(
      'Working directory: /home/me/project',
    )
  })

  test('identifies the CLI client and its app version', () => {
    expect(buildSystemPrompt({ cwd: '/work', tools: bashTools })).toContain(
      `Client environment: cli\nApp version: ${packageJson.version}`,
    )
  })

  test('says it is part of Thunderbolt, not Thunderbird or the hardware port', () => {
    const prompt = buildSystemPrompt({ cwd: '/work', tools: bashTools })
    expect(prompt).toContain(
      'part of Thunderbolt, the open-source AI workspace from Thunderbird Technologies Corporation',
    )
    expect(prompt).toContain('not the Thunderbird email client')
    expect(prompt).toContain('not the Thunderbolt hardware port')
  })

  test('never hardcodes a tool count', () => {
    expect(buildSystemPrompt({ cwd: '/work', tools: bashTools })).not.toMatch(
      /You have (\d+|four|five|six|seven) tools/,
    )
  })

  test('lists exactly the registered tools when bash is available', () => {
    const prompt = buildSystemPrompt({ cwd: '/work', tools: bashTools })
    expect(listedTools(prompt)).toEqual(['bash', 'read', 'write', 'edit', 'webfetch'])
    expect(prompt).toContain('Prefer bash')
    expect(prompt).not.toContain('Bash is unavailable')
  })

  test('lists no bash and forbids curl in a workspace-confined session', () => {
    const prompt = buildSystemPrompt({ cwd: '/work', tools: jailedTools })
    expect(listedTools(prompt)).toEqual(['read', 'write', 'edit', 'webfetch'])
    expect(prompt).not.toContain('Prefer bash')
    expect(prompt).not.toContain('Use bash with curl')
    expect(prompt).toContain('Bash is unavailable in this workspace-confined session, so do not try curl.')
  })

  test('lists the skill tool and the skill catalog when skills exist', () => {
    const prompt = buildSystemPrompt({ cwd: '/work', tools: createHarnessTools({ cwd: '/work', skills }), skills })
    expect(listedTools(prompt)).toEqual(['bash', 'read', 'write', 'edit', 'webfetch', 'skill'])
    expect(prompt).toContain('- daily-brief: Build a concise daily rundown.')
    expect(prompt).not.toContain('Gather current weather')
  })

  test('mentions web_search only when the provider adds it', () => {
    const without = buildSystemPrompt({ cwd: '/work', tools: bashTools })
    expect(without).not.toContain('web_search')

    const withSearch = buildSystemPrompt({ cwd: '/work', tools: jailedTools, webSearch: true })
    expect(listedTools(withSearch)).toEqual(['read', 'write', 'edit', 'webfetch', 'web_search'])
  })

  test('orders web access as web_search, webfetch, then permission-gated curl', () => {
    const prompt = buildSystemPrompt({ cwd: '/work', tools: bashTools, webSearch: true })
    const ladder = prompt.slice(prompt.indexOf('Web access priority:'))
    expect(ladder).toMatch(
      /^Web access priority:\n1\. Use web_search.*\n2\. Use webfetch.*\n3\. Use bash with curl only as a last resort because bash requires user permission\./,
    )
    expect(prompt).not.toMatch(/no web access/i)
  })
})
