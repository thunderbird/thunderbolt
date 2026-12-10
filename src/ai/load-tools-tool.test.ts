/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import type { ThunderboltUIMessage } from '@/types'
import type { ToolCallOptions } from 'ai'
import {
  createLoadToolsTool,
  type DeferredTools,
  loadedToolNamesFromCalls,
  loadedToolNamesFromHistory,
  resolveToolNames,
  selectActiveToolNames,
  selectStepActiveToolNames,
} from './load-tools-tool'

const connectionToolNames = new Set(['notion_search', 'notion_fetch', 'linear_list_issues'])
const deferred: DeferredTools = { connectionToolNames, skillGatedTools: new Map() }
const gated: DeferredTools = {
  connectionToolNames,
  skillGatedTools: new Map([['run_office_script', new Set(['office-docx', 'office-xlsx'])]]),
}
const toolCallOptions: ToolCallOptions = { toolCallId: 'load-call', messages: [] }

/** An assistant message holding one call to `toolName` in the given state. */
const toolMessage = (toolName: string, state = 'output-available'): ThunderboltUIMessage =>
  ({
    id: `a-${toolName}-${state}`,
    role: 'assistant',
    parts: [{ type: `tool-${toolName}`, toolCallId: 'call', state, input: {} }],
  }) as ThunderboltUIMessage

/** An assistant message holding one `skill` call that loads `name`, in the given state. */
const skillMessage = (name: unknown, state = 'output-available'): ThunderboltUIMessage =>
  ({
    id: `a-skill-${JSON.stringify(name)}-${state}`,
    role: 'assistant',
    parts: [{ type: 'tool-skill', toolCallId: 'call', state, input: { name } }],
  }) as ThunderboltUIMessage

/** A user message with the given text. */
const userMessage = (text: string): ThunderboltUIMessage =>
  ({ id: `u-${text}`, role: 'user', parts: [{ type: 'text', text }] }) as ThunderboltUIMessage

/** An assistant message holding one `load_tools` part in the given state. */
const loadMessage = (names: unknown, state = 'output-available'): ThunderboltUIMessage =>
  ({
    id: `a-${JSON.stringify(names)}-${state}`,
    role: 'assistant',
    parts: [{ type: 'tool-load_tools', toolCallId: 'call', state, input: { names } }],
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

    expect(loadedToolNamesFromHistory(messages, deferred)).toEqual(['notion_search', 'linear_list_issues'])
  })

  it('ignores errored or unfinished calls and malformed input', () => {
    const messages = [
      loadMessage(['notion_search'], 'output-error'),
      loadMessage(['notion_fetch'], 'input-available'),
      loadMessage('notion_search'),
    ]

    expect(loadedToolNamesFromHistory(messages, deferred)).toEqual([])
  })

  it('drops tools whose connection is gone', () => {
    expect(loadedToolNamesFromHistory([loadMessage(['github_search'])], deferred)).toEqual([])
  })

  it('counts connection tools the chat already called, for chats that predate load_tools', () => {
    const messages = [
      toolMessage('notion_fetch'),
      toolMessage('linear_list_issues', 'output-error'),
      toolMessage('search'),
      loadMessage(['notion_fetch']),
    ]

    expect(loadedToolNamesFromHistory(messages, deferred)).toEqual(['notion_fetch'])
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

    expect(loadedToolNamesFromHistory([message], deferred)).toEqual(['linear_list_issues'])
  })
})

describe('loadedToolNamesFromCalls', () => {
  it('reads only load_tools calls', () => {
    const calls = [
      { toolName: 'search', input: { names: ['notion_search'] } },
      { toolName: 'load_tools', input: { names: ['notion_fetch', 'nope'] } },
    ]

    expect(loadedToolNamesFromCalls(calls, deferred)).toEqual(['notion_fetch'])
  })
})

describe('selectActiveToolNames', () => {
  it('keeps every non-connection tool and only the loaded connection tools', () => {
    const all = ['search', 'load_tools', 'notion_search', 'notion_fetch', 'linear_list_issues']

    expect(selectActiveToolNames(all, deferred, ['notion_fetch'])).toEqual(['search', 'load_tools', 'notion_fetch'])
  })
})

describe('selectStepActiveToolNames', () => {
  const all = ['search', 'load_tools', 'notion_search', 'notion_fetch', 'linear_list_issues']
  const loadStep = (names: string[]) => ({ toolResults: [{ toolName: 'load_tools', input: { names } }] })

  it('starts with connection tools inactive', () => {
    expect(selectStepActiveToolNames(all, deferred, [], [])).toEqual(['search', 'load_tools'])
  })

  it('activates tools after a load_tools step', () => {
    expect(selectStepActiveToolNames(all, deferred, [], [loadStep(['notion_fetch'])])).toEqual([
      'search',
      'load_tools',
      'notion_fetch',
    ])
  })

  it('keeps tools loaded earlier in the chat', () => {
    expect(selectStepActiveToolNames(all, deferred, ['linear_list_issues'], [loadStep(['notion_search'])])).toEqual([
      'search',
      'load_tools',
      'notion_search',
      'linear_list_issues',
    ])
  })
})

describe('skill-gated tools', () => {
  const all = ['search', 'skill', 'run_office_script', 'notion_search']

  it('keeps a skill-gated tool inactive until its skill loads', () => {
    expect(selectActiveToolNames(all, gated, [])).toEqual(['search', 'skill'])
    expect(selectActiveToolNames(all, gated, ['run_office_script'])).toEqual(['search', 'skill', 'run_office_script'])
  })

  it('activates the tool when a skill call loads any skill that teaches it, slash or not', () => {
    expect(loadedToolNamesFromCalls([{ toolName: 'skill', input: { name: ' /office-xlsx' } }], gated)).toEqual([
      'run_office_script',
    ])
    expect(loadedToolNamesFromCalls([{ toolName: 'skill', input: { name: 'research' } }], gated)).toEqual([])
    expect(loadedToolNamesFromCalls([{ toolName: 'skill', input: { name: 42 } }], gated)).toEqual([])
  })

  it('activates the tool in an AI SDK step once its skill loads', () => {
    const skillStep = { toolResults: [{ toolName: 'skill', input: { name: 'office-docx' } }] }
    expect(selectStepActiveToolNames(all, gated, [], [skillStep])).toEqual(['search', 'skill', 'run_office_script'])
  })

  it('keeps the tool loaded for the rest of the chat after a finished skill call or a use of the tool', () => {
    expect(loadedToolNamesFromHistory([skillMessage('office-docx')], gated)).toEqual(['run_office_script'])
    expect(loadedToolNamesFromHistory([toolMessage('run_office_script')], gated)).toEqual(['run_office_script'])
    expect(loadedToolNamesFromHistory([skillMessage('office-docx', 'output-error')], gated)).toEqual([])
  })

  it('activates the tool for a /skill token in the message being answered, but not in an earlier one', () => {
    expect(loadedToolNamesFromHistory([userMessage('Make a memo /office-docx')], gated)).toEqual(['run_office_script'])
    expect(
      loadedToolNamesFromHistory([userMessage('Make a memo /office-docx'), userMessage('Thanks, now a haiku')], gated),
    ).toEqual([])
  })

  it('leaves the tool alone when the send offers no skill for it', () => {
    expect(selectActiveToolNames(all, deferred, [])).toEqual(['search', 'skill', 'run_office_script'])
  })
})
