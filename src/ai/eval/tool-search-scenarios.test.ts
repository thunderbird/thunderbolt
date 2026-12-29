/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import type { ThunderboltUIMessage } from '@/types'
import { scoreToolSearch, selectToolSearchScenarios, toolCallsFromParts } from './tool-search-scenarios'

const shell = { id: 'shell', turns: ['run echo'], expectedTools: ['bash'] }
const control = { id: 'control-x', turns: ['hi'], expectedTools: [] }

describe('scoreToolSearch', () => {
  it('passes a tool task when an expected tool finished and the model answered', () => {
    const score = scoreToolSearch(shell, {
      calls: [
        { toolName: 'search_tools', ok: true },
        { toolName: 'bash', ok: true },
      ],
      text: 'It printed ok.',
    })
    expect(score).toMatchObject({ passed: true, searched: true, usedExpectedTool: true, extraSearches: 0 })
  })

  it('fails a tool task answered without the tool, which is how made-up output shows', () => {
    const score = scoreToolSearch(shell, { calls: [], text: 'It printed ok.' })
    expect(score.passed).toBe(false)
    expect(score.failures).toEqual(['Never finished bash'])
  })

  it('counts failed calls and repeat searches', () => {
    const score = scoreToolSearch(shell, {
      calls: [
        { toolName: 'bash', ok: false, error: 'Tool bash not found' },
        { toolName: 'search_tools', ok: true },
        { toolName: 'search_tools', ok: true },
        { toolName: 'bash', ok: true },
      ],
      text: 'ok',
    })
    expect(score).toMatchObject({ passed: true, failedCalls: 1, extraSearches: 1 })
  })

  it('fails a control that calls any tool, and any turn that errored or stayed silent', () => {
    expect(scoreToolSearch(control, { calls: [{ toolName: 'search_tools', ok: true }], text: 'Paris' }).passed).toBe(
      false,
    )
    expect(scoreToolSearch(control, { calls: [], text: 'Paris' }).passed).toBe(true)
    expect(scoreToolSearch(control, { calls: [], text: '' }).failures).toEqual(['No reply text'])
    expect(scoreToolSearch(control, { calls: [], text: '', error: 'boom' }).failures).toEqual(['Error: boom'])
  })
})

describe('toolCallsFromParts', () => {
  it('reads finished and failed tool parts and skips text and unfinished calls', () => {
    const parts = [
      {
        type: 'dynamic-tool',
        toolName: 'search_tools',
        toolCallId: '1',
        state: 'output-available',
        input: {},
        output: {},
      },
      { type: 'dynamic-tool', toolName: 'bash', toolCallId: '2', state: 'output-error', input: {}, errorText: 'nope' },
      { type: 'dynamic-tool', toolName: 'read', toolCallId: '3', state: 'input-available', input: {} },
      { type: 'text', text: 'done' },
    ] as ThunderboltUIMessage['parts']
    expect(toolCallsFromParts(parts)).toEqual([
      { toolName: 'search_tools', ok: true },
      { toolName: 'bash', ok: false, error: 'nope' },
    ])
  })
})

describe('selectToolSearchScenarios', () => {
  it('selects by id and rejects unknown ids', () => {
    expect(selectToolSearchScenarios(['html-page']).map(({ id }) => id)).toEqual(['html-page'])
    expect(() => selectToolSearchScenarios(['nope'])).toThrow('nope')
  })
})
