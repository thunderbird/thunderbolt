/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import type { ModelProfile } from '@/types'
import { widgetRegistry } from '@/widgets'
import { appHarnessEnvironmentPrompt } from '@shared/agent-core/environment-prompt'
import { assembleBuiltInModelInput, createPrompt, createPromptParts, type PromptParams } from './prompt'

const createStubProfile = (overrides: Partial<ModelProfile> = {}): ModelProfile => ({
  modelId: 'test-model',
  temperature: null,
  maxSteps: null,
  maxAttempts: null,
  nudgeThreshold: null,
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

const baseParams: PromptParams = {
  modelName: 'Test Model',
  profile: null,
  preferredName: 'Alice',
  location: { name: 'New York', lat: 40.7, lng: -74.0 },
  localization: {
    distanceUnit: 'imperial',
    temperatureUnit: 'f',
    timeFormat: '12h',
    currency: 'USD',
  },
  integrationStatus: 'READY',
  availableToolNames: [],
}

describe('assembleBuiltInModelInput', () => {
  const sharedHistory = [
    { role: 'user' as const, content: 'first question' },
    { role: 'assistant' as const, content: 'first answer' },
  ]

  test('keeps all system content at the front and ends on the current user turn', () => {
    const firstPrompt = createPromptParts(baseParams, new Date('2026-07-10T12:00:00Z'))
    const secondPrompt = createPromptParts(baseParams, new Date('2026-07-10T12:01:00Z'))
    const fixedVolatileNotes = ['Voice mode is active.', 'Follow project style.', 'Ask responses: concise']
    const firstUserMessage = { role: 'user' as const, content: 'first follow-up' }
    const secondUserMessage = { role: 'user' as const, content: 'second follow-up' }
    const first = assembleBuiltInModelInput(
      firstPrompt.stablePrompt,
      [...sharedHistory, firstUserMessage],
      [firstPrompt.volatilePrompt, ...fixedVolatileNotes],
    )
    const second = assembleBuiltInModelInput(
      secondPrompt.stablePrompt,
      [...sharedHistory, secondUserMessage],
      [secondPrompt.volatilePrompt, ...fixedVolatileNotes],
    )
    const firstMessages = [{ role: 'system' as const, content: first.system }, ...first.messages]

    expect(firstMessages.map(({ role }) => role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(first.system).toContain(firstPrompt.stablePrompt)
    expect(first.system).toContain(firstPrompt.volatilePrompt)
    expect(first.system).toContain(fixedVolatileNotes.join('\n\n'))
    expect(first.system).not.toBe(second.system)
    expect(first.messages).toEqual([...sharedHistory, firstUserMessage])
    expect(first.messages.at(-1)).toEqual(firstUserMessage)
  })

  test('keeps volatile notes in the system prompt for sole-message and empty inputs', () => {
    const userMessage = { role: 'user' as const, content: 'hello' }
    const volatileNote = 'Current date/time: now'

    expect(assembleBuiltInModelInput('stable', [userMessage], [volatileNote])).toEqual({
      system: `stable\n\n${volatileNote}`,
      messages: [userMessage],
    })
    expect(assembleBuiltInModelInput('stable', [], [volatileNote])).toEqual({
      system: `stable\n\n${volatileNote}`,
      messages: [],
    })
  })

  test('produces one front system block for a two-turn conversation', () => {
    const currentUserMessage = { role: 'user' as const, content: 'second question' }
    const input = assembleBuiltInModelInput(
      'stable',
      [...sharedHistory, currentUserMessage],
      ['Current date/time: now', 'Voice mode is active.'],
    )
    const messages = [{ role: 'system' as const, content: input.system }, ...input.messages]
    const firstNonSystemIndex = messages.findIndex(({ role }) => role !== 'system')

    expect(firstNonSystemIndex).toBe(1)
    expect(messages.slice(firstNonSystemIndex).every(({ role }) => role !== 'system')).toBeTrue()
    expect(messages.at(-1)).toEqual(currentUserMessage)
  })
})

describe('createPrompt', () => {
  test('includes model name', () => {
    const result = createPrompt(baseParams)
    expect(result).toContain('**Test Model**')
  })

  test('includes user name when set', () => {
    const result = createPrompt(baseParams)
    expect(result).toContain('User name: Alice')
  })

  test('omits user name when empty', () => {
    const result = createPrompt({ ...baseParams, preferredName: '' })
    expect(result).not.toContain('User name:')
  })

  test('includes location when set', () => {
    const result = createPrompt(baseParams)
    expect(result).toContain('New York')
    expect(result).toContain('40.7')
  })

  test('shows unknown location fallback', () => {
    const result = createPrompt({ ...baseParams, location: {} })
    expect(result).toContain('User location: Unknown (ask before using location-based features)')
  })

  test('does not include overrides when profile is null', () => {
    const result = createPrompt(baseParams)
    expect(result).not.toContain('tools_override_text')
  })

  test('includes toolsOverride from profile', () => {
    const profile = createStubProfile({ toolsOverride: 'CUSTOM_TOOLS_OVERRIDE' })
    const result = createPrompt({ ...baseParams, profile })
    expect(result).toContain('CUSTOM_TOOLS_OVERRIDE')
  })

  test('includes linkPreviewsOverride from profile', () => {
    const profile = createStubProfile({ linkPreviewsOverride: 'CUSTOM_LINK_PREVIEWS' })
    const result = createPrompt({ ...baseParams, profile })
    expect(result).toContain('CUSTOM_LINK_PREVIEWS')
  })

  test('includes chatModeAddendum from profile', () => {
    const profile = createStubProfile({ chatModeAddendum: 'CHAT_ADDENDUM' })
    const result = createPrompt({ ...baseParams, profile })
    expect(result).toContain('CHAT_ADDENDUM')
  })

  test('always includes the Conversation Style section with the chat instructions', () => {
    const result = createPrompt(baseParams)
    expect(result).toContain('# Conversation Style')
    expect(result).toContain('Make quick decisions')
  })

  test('includes web tool rules in the stable prompt when the web tools are available', () => {
    const result = createPromptParts({ ...baseParams, availableToolNames: ['search', 'fetch_content'] })

    expect(result.stablePrompt).toContain('Web lookups use the `search` and `fetch_content` tools')
    expect(result.stablePrompt).not.toContain('Built-in web search is unavailable')
  })

  test('discloses selected provider memory only for authorized tools actually present in the request', () => {
    const active = createPromptParts({
      ...baseParams,
      availableToolNames: ['personal_notes_search'],
      selectedMemoryToolNames: ['personal_notes_search'],
    })
    expect(active.stablePrompt).toContain("Your selected memory provider's tools are available")
    expect(active.stablePrompt).not.toContain('Saved-memory tools are unavailable')
    expect(active.stablePrompt).not.toContain('expectedRevision')

    for (const params of [
      { availableToolNames: ['personal_notes_search'], selectedMemoryToolNames: [] },
      { availableToolNames: [], selectedMemoryToolNames: ['personal_notes_search'] },
    ]) {
      const unavailable = createPromptParts({ ...baseParams, ...params })
      expect(unavailable.stablePrompt).toContain('Saved-memory tools are unavailable')
      expect(unavailable.stablePrompt).not.toContain("Your selected memory provider's tools are available")
    }
  })

  test('explains missing web access before search rules and prevents unrelated tool detours', () => {
    const result = createPromptParts({ ...baseParams, availableToolNames: [] })

    expect(result.stablePrompt).not.toContain('Web lookups use the `search` and `fetch_content` tools')
    expect(result.stablePrompt).toContain('Built-in web search is unavailable for this request.')
    expect(result.stablePrompt).toContain('Say so clearly and briefly')
    expect(result.stablePrompt).toContain("do not invent today's news, current facts, sources, or citations")
    expect(result.stablePrompt).toContain('Do not load search/research skills')
    expect(result.stablePrompt).toContain('other unrelated tools as substitutes for missing web access')
    expect(result.stablePrompt).toContain('Skills provide instructions, not additional capabilities')
    expect(result.stablePrompt).toContain(
      'Tools and self-fetching widgets remain available for their documented purposes',
    )
    expect(result.stablePrompt).toContain('do not offer to check live sources until that capability is available')
    expect(result.stablePrompt).toContain('take precedence over instructions to search, verify, research')
    expect(result.stablePrompt.indexOf('Built-in web search is unavailable')).toBeLessThan(
      result.stablePrompt.indexOf('Apply these rules in order'),
    )
  })

  test('does not deny search when a provider supports searching without page fetching', () => {
    const { stablePrompt } = createPromptParts({ ...baseParams, availableToolNames: ['search'] })

    expect(stablePrompt).toContain('Web lookups use the `search` tool.')
    expect(stablePrompt).toContain('run at most one search and answer from its snippets')
    expect(stablePrompt).toContain('Built-in page fetching is unavailable')
    expect(stablePrompt).not.toContain('Built-in web search is unavailable')
    expect(stablePrompt).not.toContain('fetch the pages needed for evidence')
  })

  test('allows an available tool that actually supports the requested live lookup', () => {
    const { stablePrompt } = createPromptParts({ ...baseParams, availableToolNames: ['news_latest_headlines'] })

    expect(stablePrompt).toContain('Use another currently available tool')
    expect(stablePrompt).toContain('only if its description explicitly supports public web search')
    expect(stablePrompt).toContain('or retrieving the current information requested')
    expect(stablePrompt).toContain('If no available tool supports that lookup')
    expect(stablePrompt).toContain('a tool with "search" in its name does not by itself provide web access')
  })

  test('keeps known-URL fetching available without claiming it provides web search', () => {
    const { stablePrompt } = createPromptParts({ ...baseParams, availableToolNames: ['fetch_content'] })

    expect(stablePrompt).toContain('Built-in web search is unavailable')
    expect(stablePrompt).toContain('The `fetch_content` tool can still read a known public webpage URL')
  })

  test('keeps the reuse gate while allowing research reloads in a new user turn', () => {
    const result = createPrompt(baseParams)
    expect(result).toContain(
      'apply only to the turn that produced them; each new user turn starts with a fresh web budget',
    )
    expect(result).toContain(
      'For deeper or continued research needing new sources or dimensions, load the research skill once in the current turn',
    )
    expect(result).toContain(
      'even if its instructions or a previous load remain in history, unless the current user message contains /research',
    )
    expect(result).toContain(
      'This does not apply to acknowledgments, summaries, translations, repeated data, narrow checks, or deeper explanations needing no external sources',
    )
    expect(result).toContain(
      "Except for the research skill reload required above, don't repeat a tool call you already made this conversation with the same inputs—reuse sufficient earlier results",
    )
  })

  test('keeps the time-sensitive re-search carve-out', () => {
    const result = createPrompt(baseParams)
    expect(result).toContain('time-sensitive that may have changed')
  })

  test('limits quick web lookups to one search and conditional fetching', () => {
    const result = createPrompt({ ...baseParams, availableToolNames: ['search', 'fetch_content'] })
    expect(result).toContain('run at most one search')
    expect(result).toContain('Fetch a page only when the snippets are insufficient')
  })

  test('tool-capable models get the skill listing without instruction bodies', () => {
    const result = createPrompt({
      ...baseParams,
      supportsTools: true,
      skills: [
        {
          name: 'daily-brief',
          description: 'Use for a daily rundown.',
          instruction: 'Gather private full instructions here.',
        },
      ],
    })

    expect(result).toContain('## Skills')
    expect(result).toContain('Use the `skill` tool')
    expect(result).toContain('- daily-brief: Use for a daily rundown.')
    expect(result).not.toContain('Gather private full instructions here.')
  })

  test('non-tool models get the skill catalog and full instruction bodies inline', () => {
    const result = createPrompt({
      ...baseParams,
      supportsTools: false,
      skills: [
        {
          name: 'weather',
          description: 'Use for weather forecasts.',
          instruction: 'Emit the weather widget contract.',
        },
      ],
    })

    expect(result).toContain('- weather: Use for weather forecasts.')
    expect(result).toContain('Full skill instructions:')
    expect(result).toContain('### weather\nEmit the weather widget contract.')
    expect(result).not.toContain('Use the `skill` tool')
  })

  test('does not inject widget instruction bodies into every prompt', () => {
    const result = createPrompt(baseParams)

    for (const widget of widgetRegistry) {
      if ('instructions' in widget.module) {
        expect(result).not.toContain(widget.module.instructions)
      }
    }
    expect(result).not.toContain('# Widget Components')
  })

  test('keeps citation tags forbidden after removing widget instruction injection', () => {
    const result = createPrompt(baseParams)

    expect(result).toContain('Do not emit <widget:citation> tags')
    expect(result).toContain('carry no source number')
    expect(result).toContain('cite every fact from a [Source N] result with [N]')
  })

  test('keeps the per-turn timestamp at the end of the complete stateless prompt', () => {
    const result = createPrompt(baseParams)
    expect(result.indexOf('Current date/time')).toBeGreaterThan(result.indexOf('# Output Format'))
    expect(result.indexOf('Current date/time')).toBeGreaterThan(result.indexOf('# Tools'))
  })

  test('keeps the stable # Context block (user profile + integration status) in the prefix', () => {
    const result = createPrompt(baseParams)
    expect(result.indexOf('# Context')).toBeLessThan(result.indexOf('# Tools'))
    expect(result.indexOf('Integration status:')).toBeLessThan(result.indexOf('# Tools'))
  })

  test('keeps user-controlled fields out of the trailing suffix (no injection-by-recency)', () => {
    const result = createPrompt(baseParams)
    expect(result.indexOf('User name:')).toBeLessThan(result.indexOf('Current date/time'))
    expect(result.indexOf('User location:')).toBeLessThan(result.indexOf('Current date/time'))
  })

  test('appends the timestamp after the Conversation Style block so it stays last', () => {
    const result = createPrompt(baseParams)
    expect(result.indexOf('# Conversation Style')).toBeLessThan(result.indexOf('Current date/time'))
  })

  test('separates stable instructions from the minute-precision timestamp', () => {
    const first = createPromptParts(baseParams, new Date('2026-07-10T12:00:01Z'))
    const sameMinute = createPromptParts(baseParams, new Date('2026-07-10T12:00:59Z'))
    const nextMinute = createPromptParts(baseParams, new Date('2026-07-10T12:01:00Z'))

    expect(first.stablePrompt).toBe(nextMinute.stablePrompt)
    expect(first.stablePrompt).not.toContain('Current date/time')
    expect(first.volatilePrompt).toBe(sameMinute.volatilePrompt)
    expect(first.volatilePrompt).not.toBe(nextMinute.volatilePrompt)
    expect(first.fullPrompt).toBe(`${first.stablePrompt}\n\n${first.volatilePrompt}`)
  })

  test('names the app language as the fallback reply language', () => {
    expect(createPrompt(baseParams)).toContain('or use English if the conversation has none yet')
    expect(createPrompt({ ...baseParams, appLanguage: 'ja' })).toContain(
      'or use Japanese if the conversation has none yet',
    )
    // CLDR words this one as either "Brazilian Portuguese" or "Portuguese (Brazil)"
    // depending on the ICU build, so match the language rather than the phrasing.
    expect(createPrompt({ ...baseParams, appLanguage: 'pt-BR' })).toMatch(/or use [^\n]*Portuguese[^\n]*if the/)
  })

  test('makes the reply language sticky against foreign-language content in the thread', () => {
    const result = createPrompt(baseParams)

    expect(result).toContain('Reply in the language of the conversation.')
    expect(result).toContain('a search result in another language does not change it')
    expect(result).toContain('Summarize tool and search results in the reply language')
    expect(result).toContain('Switch only on a clear signal')
  })

  test('keeps the date/time line in its original format', () => {
    // The options as they stood inline before the line moved to a shared helper. Comparing against them,
    // rather than a literal, pins the format without pinning ICU-dependent CLDR output.
    const sent = new Date('2026-07-10T12:00:00Z')
    const original = `Current date/time: ${sent.toLocaleString('en', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    })}`
    expect(createPromptParts(baseParams, sent).volatilePrompt).toBe(original)
  })

  test('keeps the Language section byte-identical to its tuned wording', () => {
    // The eval baseline and the prompt cache are keyed on this exact text, so a change to the shared
    // helper must show up here. `\u2014` is the shipped dash, escaped to keep it out of the source.
    const section = createPrompt({ ...baseParams, appLanguage: 'de' }).match(/# Language\n[\s\S]*?(?=\n\n# )/)?.[0]
    expect(section).toBe(
      [
        '# Language',
        'Reply in the language of the conversation.',
        '- Once a language is established, stay in it\u2014a quoted error message, a pasted log, code, or a search result in another language does not change it',
        '- Summarize tool and search results in the reply language rather than quoting them verbatim in the source language',
        '- When the latest message establishes no language (very short, only code, a URL, or proper nouns only), keep the language already in use, or use German if the conversation has none yet',
        '- Switch only on a clear signal: a full message written in another language, or an explicit request such as "responde em espanhol"',
      ].join('\n'),
    )
  })

  test('places the language directive with the other output rules', () => {
    const result = createPrompt(baseParams)

    expect(result.indexOf('# Output Format')).toBeLessThan(result.indexOf('# Language'))
    expect(result.indexOf('# Language')).toBeLessThan(result.indexOf('# Conversation Style'))
  })

  test('carries the language directive into the legacy engine assembly', () => {
    const { stablePrompt, volatilePrompt } = createPromptParts({ ...baseParams, appLanguage: 'ja' })
    const { system } = assembleBuiltInModelInput(stablePrompt, [], [volatilePrompt])

    expect(system).toContain('# Language')
    expect(system).toContain('or use Japanese if the conversation has none yet')
    expect(system.indexOf('# Language')).toBeLessThan(system.indexOf('Current date/time'))
  })

  test('keeps the injected date in the source locale whatever the app language', () => {
    const sent = new Date('2026-07-10T12:00:00Z')
    const english = createPromptParts(baseParams, sent)
    const japanese = createPromptParts({ ...baseParams, appLanguage: 'ja' }, sent)

    expect(english.volatilePrompt).toContain('July 10, 2026')
    expect(japanese.volatilePrompt).toBe(english.volatilePrompt)
  })

  test('does not include the Pi app harness environment', () => {
    const result = createPromptParts(baseParams)

    expect(result.fullPrompt).not.toContain(appHarnessEnvironmentPrompt)
  })
})

test('includes coordinates on the equator and prime meridian', () => {
  expect(createPrompt({ ...baseParams, location: { name: 'Null Island', lat: 0, lng: 0 } })).toContain(
    'User location: Null Island (0, 0)',
  )
})

describe('Thunderbolt section', () => {
  const aboutSkill = { name: 'about-thunderbolt', description: 'About Thunderbolt', instruction: 'FAQ' }

  test('says what Thunderbolt is, ahead of user-controlled context', () => {
    const prompt = createPrompt(baseParams)
    expect(prompt).toStartWith("You are Thunderbolt's executive assistant, using the **Test Model** model.")
    expect(prompt).toContain('It is its own product, not part of Thunderbird.')
    expect(prompt).toContain('\n# Thunderbolt\n')
    expect(prompt.indexOf('\n# Thunderbolt\n')).toBeLessThan(prompt.indexOf('\n# Context\n'))
  })

  test('sends product questions to the skill when the request offers it', () => {
    const prompt = createPrompt({ ...baseParams, skills: [aboutSkill] })
    expect(prompt).toContain('load the `about-thunderbolt` skill')
    expect(prompt).toContain('if the skill does not load, point the user to https://thunderbolt.io/docs')
  })

  test.each([
    ['the request does not offer the skill', baseParams],
    ['the model cannot call tools', { ...baseParams, skills: [aboutSkill], supportsTools: false }],
  ])('points to the docs when %s', (_case, params) => {
    const prompt = createPrompt(params)
    expect(prompt).not.toContain('load the `about-thunderbolt` skill')
    expect(prompt).toContain('point the user to https://thunderbolt.io/docs instead')
  })

  test("speaks as the operator's product on a rebranded deployment", () => {
    const prompt = createPrompt({ ...baseParams, operatorAppName: 'Acme AI', skills: [aboutSkill] })
    expect(prompt).toStartWith("You are Acme AI's executive assistant, using the **Test Model** model.")
    expect(prompt).not.toContain('# Thunderbolt')
    expect(prompt).not.toContain('thunderbolt.io')
    expect(prompt).toContain('provided\n\n# Context\n')
  })
})

describe('compactStablePrompt', () => {
  const skills = [
    { name: 'weather', description: 'Show a forecast. Use it for any weather question.', instruction: 'Steps' },
    { name: 'long', description: `Use this skill ${'for many things '.repeat(20)}`, instruction: 'Steps' },
  ]
  const params: PromptParams = {
    ...baseParams,
    availableToolNames: ['search', 'fetch_content', 'save_memory', 'read_memory'],
    skills,
    mcpServersSummary: '- notion: notion_search',
    projectSection: '# Project\nShip the launch.',
  }

  test('is a small fraction of the full stable prompt', () => {
    const { stablePrompt, compactStablePrompt } = createPromptParts(params)
    expect(compactStablePrompt.length).toBeLessThan(stablePrompt.length / 2)
  })

  test("keeps the citation rule, the user's context, the project and the tools", () => {
    const { compactStablePrompt } = createPromptParts(params)
    expect(compactStablePrompt).toStartWith("You are Thunderbolt's assistant, using the **Test Model** model.")
    expect(compactStablePrompt).toContain('labelled [Source N] with [N]')
    expect(compactStablePrompt).toContain('User name: Alice')
    expect(compactStablePrompt).toContain('# Project\nShip the launch.')
    expect(compactStablePrompt).toContain('Use `search` (then `fetch_content`')
    expect(compactStablePrompt).toContain('call read_memory, then save_memory')
    expect(compactStablePrompt).toContain('- notion: notion_search')
    expect(compactStablePrompt).toContain('Reply in the language of the conversation, or English')
    expect(compactStablePrompt).not.toContain('## Link Previews')
  })

  test('lists each skill by its first sentence, shortened to fit', () => {
    const { compactStablePrompt } = createPromptParts(params)
    expect(compactStablePrompt).toContain('- weather: Show a forecast.\n')
    const longLine = compactStablePrompt.split('\n').find((line) => line.startsWith('- long: '))
    expect(longLine).toEndWith('…')
    expect(longLine!.length).toBeLessThanOrEqual('- long: '.length + 90)
  })

  test('says when web search and memory are unavailable', () => {
    const { compactStablePrompt } = createPromptParts(baseParams)
    expect(compactStablePrompt).toContain('Web search is unavailable.')
    expect(compactStablePrompt).toContain('Saved memory is unavailable')
  })

  test('lists no skills for a model that cannot load them', () => {
    const { compactStablePrompt } = createPromptParts({ ...params, supportsTools: false })
    expect(compactStablePrompt).not.toContain('## Skills')
  })
})
