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

describe('agent steps', () => {
  /** A controller that starts each operation the way the real queue does, so the step reaches the activity banner. */
  const setupSteps = () => {
    const start = (options?: { onStart?: () => void }) => options?.onStart?.()
    const controller = {
      list: () => [{ sessionId: 'page-1', url: 'https://example.com/' }],
      snapshot: mock(async (_id: string, _screenshot: boolean, options?: { onStart?: () => void }) => {
        start(options)
        return snapshot
      }),
      navigate: mock(async (_id: string, _navigation: unknown, options?: { onStart?: () => void }) => {
        start(options)
        return snapshot
      }),
      act: mock(async (_id: string, _action: unknown, options?: { onStart?: () => void }) => {
        start(options)
        return snapshot
      }),
      selectForAgent: mock(async (_id: string, options?: { onStart?: () => void }) => start(options)),
      openForAgent: mock(async (_page: unknown, options: { onOpen: (id: string) => void }) => {
        options.onOpen('page-2')
        return 'page-2'
      }),
    } as unknown as typeof pageController
    const claimPage = mock(
      (_id: string, signal?: AbortSignal, _step?: unknown) => signal ?? new AbortController().signal,
    )
    const activity = {
      assertControl: (signal?: AbortSignal) => signal ?? new AbortController().signal,
      claimPage,
      releasePage: () => {},
    }
    const tools = createPageTools({ controller, activity, allowInput: true })
    const run = (name: string, input: Record<string, unknown>) =>
      tools[name].execute!(input, {} as ToolExecutionOptions)
    return { claimPage, run }
  }

  it('tells the banner what each tool is doing to the page', async () => {
    const { claimPage, run } = setupSteps()
    await run('page_open', { url: 'https://example.com/pricing' })
    await run('page_open', { url: 'about:blank' })
    await run('page_snapshot', { sessionId: 'page-1' })
    await run('page_navigate', { sessionId: 'page-1', action: 'back' })
    await run('page_action', { sessionId: 'page-1', type: 'click', x: 10, y: 10 })
    expect(claimPage.mock.calls.map(([id, , step]) => [id, step])).toEqual([
      ['page-2', { kind: 'open', host: 'example.com' }],
      ['page-2', { kind: 'open', host: undefined }],
      ['page-1', { kind: 'read' }],
      ['page-1', { kind: 'navigate' }],
      ['page-1', { kind: 'act' }],
    ])
  })

  it('clears the step for tools that do not change what the agent is looking at', async () => {
    const { claimPage, run } = setupSteps()
    await run('page_select', { sessionId: 'page-1' })
    expect(claimPage.mock.calls.map(([id, , step]) => [id, step])).toEqual([['page-1', undefined]])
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
