/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { DynamicToolUIPart } from 'ai'
import { describe, expect, it } from 'bun:test'
import { z } from 'zod'
import { mapToolOutput, parseToolOutput } from './tool-output'

const schema = z.object({ count: z.number() })
const part = (output: unknown) =>
  ({
    type: 'dynamic-tool',
    toolName: 't',
    toolCallId: 'c',
    state: 'output-available',
    input: {},
    output,
  }) as DynamicToolUIPart
const double = (value: unknown) => ({ ...(value as { count: number }), count: (value as { count: number }).count * 2 })

describe('mapToolOutput', () => {
  it('maps every shape parseToolOutput reads, keeping fields the schema does not name', () => {
    const shapes = [
      { count: 1, note: 'kept' },
      { details: { count: 1, note: 'kept' }, content: [] },
      { content: [{ type: 'text', text: JSON.stringify({ count: 1, note: 'kept' }) }] },
    ]
    for (const output of shapes) {
      const mapped = mapToolOutput(schema, part(output), double)
      expect(parseToolOutput(schema, mapped)).toEqual({ count: 2 })
      expect(JSON.stringify(mapped.output)).toContain('kept')
    }
  })

  it('maps both copies of an MCP result, details and the JSON text', () => {
    const output = {
      details: { count: 1, note: 'kept' },
      content: [{ type: 'text', text: JSON.stringify({ count: 1, note: 'kept' }) }],
    }
    const mapped = mapToolOutput(schema, part(output), double).output as typeof output
    expect(mapped.details).toEqual({ count: 2, note: 'kept' })
    expect(JSON.parse(mapped.content[0].text)).toEqual({ count: 2, note: 'kept' })
  })

  it('leaves a part whose output matches no shape as it is', () => {
    const unmatched = part({ other: true })
    expect(mapToolOutput(schema, unmatched, double)).toBe(unmatched)
  })
})
