/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'

import type { Tool } from './webmcp'
import {
  maxHostToolNameLength,
  resolveCallableTool,
  isExposed,
  maxHostToolSchemaChars,
  toWireDescriptors,
  toWireError,
  toWireResult,
} from './wire-tools'

const tool = (overrides: Partial<Tool> = {}): Tool => ({
  name: 'highlight',
  title: '',
  description: 'Highlights a row.',
  inputSchema: { type: 'object' },
  outputSchema: { type: 'string' },
  source: null,
  origin: 'https://app.example',
  annotations: null,
  ...overrides,
})

describe('toWireDescriptors', () => {
  it('keeps the descriptor fields the host reads, and nothing callable', () => {
    const { descriptors } = toWireDescriptors([
      tool({
        title: 'Highlight',
        annotations: { readOnlyHint: true, untrustedContentHint: false, consequentialHint: false, debugging: false },
      }),
    ])

    expect(descriptors).toEqual([
      {
        name: 'highlight',
        description: 'Highlights a row.',
        inputSchema: { type: 'object' },
        annotations: { readOnlyHint: true, title: 'Highlight' },
      },
    ])
  })

  it('rejects an array inputSchema, which the host would drop without a word', () => {
    const { descriptors, rejected } = toWireDescriptors([tool({ inputSchema: [] })])

    expect(descriptors).toEqual([])
    expect(rejected).toEqual([{ name: 'highlight', reason: 'its inputSchema must be a JSON object, not an array' }])
  })

  it('skips a tool without natural language properties without reporting it', () => {
    expect(toWireDescriptors([tool({ description: '', inputSchema: null })])).toEqual({ descriptors: [], rejected: [] })
  })

  it('rejects a name a model provider would refuse, with the reason', () => {
    const { descriptors, rejected } = toWireDescriptors([
      tool({ name: 'with.dot' }),
      tool({ name: 'a'.repeat(maxHostToolNameLength + 1) }),
      tool({ name: 'a'.repeat(maxHostToolNameLength) }),
    ])

    expect(descriptors.map((descriptor) => descriptor.name)).toEqual(['a'.repeat(maxHostToolNameLength)])
    expect(rejected.map(({ name }) => name)).toEqual(['with.dot', 'a'.repeat(maxHostToolNameLength + 1)])
  })

  it('rejects an inputSchema over the host budget', () => {
    const { rejected } = toWireDescriptors([tool({ inputSchema: { description: 'x'.repeat(maxHostToolSchemaChars) } })])

    expect(rejected[0]?.reason).toContain(`${maxHostToolSchemaChars}-character limit`)
  })
})

describe('toWireResult', () => {
  it('unwraps a string result so the model reads the text, not a JSON literal', () => {
    expect(toWireResult(JSON.stringify('line one\nline two'))).toEqual({ content: 'line one\nline two' })
  })

  it('passes any other result on as its JSON text', () => {
    expect(toWireResult('{"total":3}')).toEqual({ content: '{"total":3}' })
    expect(toWireResult('null')).toEqual({ content: 'null' })
  })
})

describe('toWireError', () => {
  it('names the failure by the DOMException WebMCP rejected with', () => {
    expect(toWireError('t', new DOMException('', 'NotFoundError'))).toEqual({
      content: 'No tool named "t" is registered.',
      isError: true,
    })
    expect(toWireError('t', new DOMException('detail', 'OperationError'))).toEqual({
      content: 'The t tool threw an error or returned no value.',
      isError: true,
    })
    expect(toWireError('t', new TypeError('bad input'))).toEqual({
      content: 'The t tool could not run: bad input',
      isError: true,
    })
  })
})

describe('isExposed and resolveCallableTool', () => {
  it('hides a tool without natural language properties from both list and call', () => {
    const hidden = tool({ name: 'hidden', description: '', inputSchema: null })
    expect(isExposed(hidden)).toBe(false)
    expect(resolveCallableTool([hidden], 'hidden')).toEqual({
      failure: { content: 'The hidden tool is not available to Thunderbolt.', isError: true },
    })
  })

  it('refuses to call a tool the list would reject, and says why', () => {
    const oversized = tool({ name: 'big', inputSchema: { pad: 'x'.repeat(maxHostToolSchemaChars) } })
    expect(toWireDescriptors([oversized]).rejected.map(({ name }) => name)).toEqual(['big'])
    const resolved = resolveCallableTool([oversized], 'big')
    expect(resolved).toHaveProperty('failure.content', expect.stringContaining('not available to Thunderbolt'))
    expect(resolved).toHaveProperty('failure.content', expect.stringContaining('character limit'))
  })

  it('reports a name nothing registered as not registered', () => {
    expect(resolveCallableTool([tool()], 'ghost')).toEqual({
      failure: { content: 'No tool named "ghost" is registered.', isError: true },
    })
  })

  it('finds an exposed tool by name', () => {
    const wanted = tool({ name: 'wanted' })
    expect(resolveCallableTool([tool(), wanted], 'wanted')).toEqual({ tool: wanted })
  })
})
