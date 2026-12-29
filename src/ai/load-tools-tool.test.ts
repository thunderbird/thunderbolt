/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import type { ThunderboltUIMessage } from '@/types'
import type { ToolCallOptions } from 'ai'
import {
  createLoadToolsTool,
  loadedToolNamesFromCalls,
  loadedToolNamesFromHistory,
  resolveToolNames,
  selectActiveToolNames,
  selectStepActiveToolNames,
} from './load-tools-tool'

const connectionToolNames = new Set(['notion_search', 'notion_fetch', 'linear_list_issues'])
const toolCallOptions: ToolCallOptions = { toolCallId: 'load-call', messages: [] }

/** An assistant message holding one call to `toolName` in the given state. */
const toolMessage = (toolName: string, state = 'output-available'): ThunderboltUIMessage =>
  ({
    id: `a-${toolName}-${state}`,
    role: 'assistant',
    parts: [{ type: `tool-${toolName}`, toolCallId: 'call', state, input: {} }],
  }) as ThunderboltUIMessage

/** An assistant message holding one `load_tools` part in the given state. */
const loadMessage = (names: unknown, state = 'output-available'): ThunderboltUIMessage =>
  ({
    id: `a-${JSON.stringify(names)}-${state}`,
    role: 'assistant',
    parts: [{ type: 'tool-load_tools', toolCallId: 'call', state, input: { names } }],
  }) as ThunderboltUIMessage

/** An assistant message holding one `search_tools` part whose stored Pi result loaded `loaded`. */
const searchMessage = (loaded: unknown, state = 'output-available'): ThunderboltUIMessage =>
  ({
    id: `a-search-${JSON.stringify(loaded)}-${state}`,
    role: 'assistant',
    parts: [
      {
        type: 'tool-search_tools',
        toolCallId: 'call',
        state,
        input: { query: 'anything' },
        output: { content: [{ type: 'text', text: 'Loaded these tools.' }], details: { loaded } },
      },
    ],
  }) as ThunderboltUIMessage

describe('resolveToolNames', () => {
  it('splits known and unknown names and drops duplicates', () => {
    expect(resolveToolNames(['notion_search', 'nope', 'notion_search', 'nope'], connectionToolNames)).toEqual({
      loaded: ['notion_search'],
      notFound: ['nope'],
    })
  })

  it('ignores non-string entries', () => {
    expect(resolveToolNames([42, null, 'notion_fetch'], connectionToolNames)).toEqual({
      loaded: ['notion_fetch'],
      notFound: [],
    })
  })
})

describe('createLoadToolsTool', () => {
  it('returns the loaded names and the unknown ones', async () => {
    const loadTools = createLoadToolsTool(connectionToolNames)

    expect(await loadTools.execute?.({ names: ['notion_fetch', 'nope'] }, toolCallOptions)).toEqual({
      loaded: ['notion_fetch'],
      notFound: ['nope'],
    })
  })

  it('throws when no name matches', async () => {
    const loadTools = createLoadToolsTool(connectionToolNames)

    await expect(loadTools.execute?.({ names: ['nope'] }, toolCallOptions)).rejects.toThrow(
      'No connection tools match: nope',
    )
  })
})

describe('loadedToolNamesFromHistory', () => {
  it('collects names from finished load_tools calls across turns', () => {
    const messages = [loadMessage(['notion_search']), loadMessage(['linear_list_issues', 'notion_search'])]

    expect(loadedToolNamesFromHistory(messages, connectionToolNames)).toEqual(['notion_search', 'linear_list_issues'])
  })

  it('ignores errored or unfinished calls and malformed input', () => {
    const messages = [
      loadMessage(['notion_search'], 'output-error'),
      loadMessage(['notion_fetch'], 'input-available'),
      loadMessage('notion_search'),
    ]

    expect(loadedToolNamesFromHistory(messages, connectionToolNames)).toEqual([])
  })

  it('counts tools a finished search_tools call loaded, if they are still deferred', () => {
    const deferred = new Set(['bash', 'render_html', ...connectionToolNames])
    const messages = [
      searchMessage(['bash', 'gone_tool']),
      searchMessage(['render_html'], 'output-error'),
      searchMessage('bash'),
      searchMessage(['notion_search']),
    ]

    expect(loadedToolNamesFromHistory(messages, deferred)).toEqual(['bash', 'notion_search'])
  })

  it('drops tools whose connection is gone', () => {
    expect(loadedToolNamesFromHistory([loadMessage(['github_search'])], connectionToolNames)).toEqual([])
  })

  it('counts connection tools the chat already called, for chats that predate load_tools', () => {
    const messages = [
      toolMessage('notion_fetch'),
      toolMessage('linear_list_issues', 'output-error'),
      toolMessage('search'),
      loadMessage(['notion_fetch']),
    ]

    expect(loadedToolNamesFromHistory(messages, connectionToolNames)).toEqual(['notion_fetch'])
  })

  it('counts connection tools stored as dynamic-tool parts', () => {
    const message = {
      id: 'a-dynamic',
      role: 'assistant',
      parts: [
        {
          type: 'dynamic-tool',
          toolName: 'linear_list_issues',
          toolCallId: 'call',
          state: 'output-available',
          input: {},
        },
      ],
    } as ThunderboltUIMessage

    expect(loadedToolNamesFromHistory([message], connectionToolNames)).toEqual(['linear_list_issues'])
  })
})

describe('loadedToolNamesFromCalls', () => {
  it('reads only load_tools calls', () => {
    const calls = [
      { toolName: 'search', input: { names: ['notion_search'] } },
      { toolName: 'load_tools', input: { names: ['notion_fetch', 'nope'] } },
    ]

    expect(loadedToolNamesFromCalls(calls, connectionToolNames)).toEqual(['notion_fetch'])
  })
})

describe('selectActiveToolNames', () => {
  it('keeps every non-connection tool and only the loaded connection tools', () => {
    const all = ['search', 'load_tools', 'notion_search', 'notion_fetch', 'linear_list_issues']

    expect(selectActiveToolNames(all, connectionToolNames, ['notion_fetch'])).toEqual([
      'search',
      'load_tools',
      'notion_fetch',
    ])
  })
})

describe('selectStepActiveToolNames', () => {
  const all = ['search', 'load_tools', 'notion_search', 'notion_fetch', 'linear_list_issues']
  const loadStep = (names: string[]) => ({ toolResults: [{ toolName: 'load_tools', input: { names } }] })

  it('starts with connection tools inactive', () => {
    expect(selectStepActiveToolNames(all, connectionToolNames, [], [])).toEqual(['search', 'load_tools'])
  })

  it('activates tools after a load_tools step', () => {
    expect(selectStepActiveToolNames(all, connectionToolNames, [], [loadStep(['notion_fetch'])])).toEqual([
      'search',
      'load_tools',
      'notion_fetch',
    ])
  })

  it('keeps tools loaded earlier in the chat', () => {
    expect(
      selectStepActiveToolNames(all, connectionToolNames, ['linear_list_issues'], [loadStep(['notion_search'])]),
    ).toEqual(['search', 'load_tools', 'notion_search', 'linear_list_issues'])
  })
})
