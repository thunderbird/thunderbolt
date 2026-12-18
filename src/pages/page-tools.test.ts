/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, mock } from 'bun:test'
import type { ToolExecutionOptions } from 'ai'
import type { pageController } from './page-controller'
import { createPageTools, pageToolPrompt, pageToolPromptFor } from './page-tools'

const snapshot = { documentId: 'doc', url: 'https://example.com/next', title: 'Next', text: '', elements: [] }

const setup = (currentUrl: string) => {
  const navigate = mock(async () => snapshot)
  const controller = {
    list: () => [{ sessionId: 'page-1', url: currentUrl }],
    navigate,
  } as unknown as typeof pageController
  const activity = {
    assertControl: (signal?: AbortSignal) => signal ?? new AbortController().signal,
    claimPage: (_id: string, signal?: AbortSignal) => signal ?? new AbortController().signal,
    releasePage: () => {},
  }
  const tools = createPageTools({ controller, activity })
  const run = (input: { action: 'navigate' | 'back'; url?: string }) =>
    tools.page_navigate.execute!({ sessionId: 'page-1', ...input }, {} as ToolExecutionOptions)
  return { navigate, run }
}

describe('page_navigate', () => {
  it('sends the agent to page_open for a different website instead of rewriting the open page', async () => {
    const { navigate, run } = setup('https://example.com/')
    await expect(run({ action: 'navigate', url: 'https://duckduckgo.com/' })).rejects.toThrow('page_open')
    expect(navigate).not.toHaveBeenCalled()
  })

  it('still moves within the same site, to or from a blank page, and back or forward', async () => {
    const same = setup('https://example.com/')
    await same.run({ action: 'navigate', url: 'https://example.com/next' })
    const blank = setup('about:blank')
    await blank.run({ action: 'navigate', url: 'https://duckduckgo.com/' })
    const back = setup('https://example.com/')
    await back.run({ action: 'back' })
    expect([same, blank, back].map(({ navigate }) => navigate.mock.calls.length)).toEqual([1, 1, 1])
  })
})

describe('platform wording', () => {
  const pageOpenDescription = (canOpenWebsites: boolean) =>
    createPageTools({
      controller: {} as unknown as typeof pageController,
      activity: {
        assertControl: () => new AbortController().signal,
        claimPage: () => new AbortController().signal,
        releasePage: () => {},
      },
      canOpenWebsites: () => canOpenWebsites,
    }).page_open.description

  it('tells only the web app that it cannot open websites', () => {
    expect(pageOpenDescription(false)).toContain('On web the site is not loaded')
    expect(pageOpenDescription(true)).not.toContain('not loaded')
    expect(pageToolPromptFor(false)).toContain('cannot open external websites')
    expect(pageToolPromptFor(true)).toBe(pageToolPrompt)
    expect(pageToolPrompt).not.toContain('cannot open')
  })
})
