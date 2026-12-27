/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'

import {
  hostToolNamePattern,
  maxHostToolNameLength,
  maxHostToolSchemaChars,
  type WireToolDescriptor,
  type WireToolResult,
} from '../miniapps/sdk/src/wire-tools'
import { espLimits } from './embedded-surface-protocol'
import {
  espMaxToolNameChars,
  espMaxToolSchemaChars,
  espToolCallResultSchema,
  espToolNamePattern,
  espToolSchema,
  parseEspTools,
} from './embedded-surface-tools'
import {
  maxToolDescriptionChars,
  maxToolNameChars,
  maxToolSchemaChars,
  maxToolsPerApp,
  miniAppToolSchema,
  toolsCallResultSchema,
} from './mini-app-protocol'

const descriptor = (overrides: Record<string, unknown> = {}) => ({
  name: 'fill_order',
  description: 'Fills an order.',
  inputSchema: { type: 'object' },
  ...overrides,
})

const parse = (...tools: unknown[]) => parseEspTools({ tools })

describe('tool limits', () => {
  it('match across the host, the v3 wire and the SDK, which cannot import this file', () => {
    expect(maxToolNameChars).toBe(espMaxToolNameChars)
    expect(maxToolSchemaChars).toBe(espMaxToolSchemaChars)
    expect(maxHostToolNameLength).toBe(espMaxToolNameChars)
    expect(maxHostToolSchemaChars).toBe(espMaxToolSchemaChars)
  })

  it('derive the v3 wire description, count and result limits from the core', () => {
    expect(maxToolDescriptionChars).toBe(espLimits.toolDescription)
    expect(maxToolsPerApp).toBe(espLimits.toolsPerSurface)
    expect(toolsCallResultSchema.parse({ content: 'y'.repeat(espLimits.toolResult + 1) }).content).toHaveLength(
      espLimits.toolResult,
    )
  })

  it('share one name pattern, including the SDK copy', () => {
    expect(hostToolNamePattern.source).toBe(espToolNamePattern.source)
    expect(hostToolNamePattern.flags).toBe(espToolNamePattern.flags)
  })
})

/**
 * The SDK cannot import this package, so its wire types are a hand-kept mirror.
 * Typing a value as the SDK's type and parsing it here fails when either side's
 * shape moves without the other.
 */
describe('the SDK wire shapes', () => {
  const descriptor: WireToolDescriptor = {
    name: 'fill_order',
    description: 'Fills an order.',
    inputSchema: { type: 'object' },
    annotations: { readOnlyHint: true, title: 'Fill order' },
  }

  it('parse as a descriptor on both the ESP and the v3 wire', () => {
    expect(espToolSchema.parse(descriptor)).toEqual(descriptor)
    expect(miniAppToolSchema.parse(descriptor)).toEqual(descriptor)
  })

  it('parse as a result on both the ESP and the v3 wire', () => {
    const result: WireToolResult = { content: 'done', isError: true }

    expect(espToolCallResultSchema.parse(result)).toEqual(result)
    expect(toolsCallResultSchema.parse(result)).toEqual(result)
  })
})

describe('parseEspTools', () => {
  it('keeps a valid descriptor', () => {
    expect(parse(descriptor())).toEqual({ tools: [descriptor()], dropped: 0 })
  })

  it('drops a name over the cap or outside the allowed characters', () => {
    const { tools, dropped } = parse(
      descriptor({ name: 'a'.repeat(espMaxToolNameChars) }),
      descriptor({ name: 'a'.repeat(espMaxToolNameChars + 1) }),
      descriptor({ name: 'has.dot' }),
    )
    expect(tools.map((tool) => tool.name.length)).toEqual([espMaxToolNameChars])
    expect(dropped).toBe(2)
  })

  it('drops a missing or empty description', () => {
    expect(parse(descriptor({ description: '' }), descriptor({ description: undefined })).dropped).toBe(2)
  })

  it('clamps a long description rather than dropping the tool', () => {
    const { tools } = parse(descriptor({ description: 'd'.repeat(espLimits.toolDescription + 50) }))
    expect(tools[0]?.description).toHaveLength(espLimits.toolDescription)
  })

  it('drops a schema over the size budget, but keeps one at it', () => {
    const sized = (chars: number) => ({ p: 'x'.repeat(chars - '{"p":""}'.length) })
    expect(parse(descriptor({ inputSchema: sized(espMaxToolSchemaChars) })).tools).toHaveLength(1)
    expect(parse(descriptor({ inputSchema: sized(espMaxToolSchemaChars + 1) })).dropped).toBe(1)
  })

  it('drops a schema that cannot be serialized without losing its siblings', () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    const { tools, dropped } = parse(
      descriptor({ name: 'big_int', inputSchema: { n: 1n } }),
      descriptor({ name: 'cyclic', inputSchema: cyclic }),
      descriptor({ name: 'fine' }),
    )
    expect(tools.map((tool) => tool.name)).toEqual(['fine'])
    expect(dropped).toBe(2)
  })

  it('reads an invalid annotation as absent without dropping the tool', () => {
    const { tools } = parse(descriptor({ annotations: { readOnlyHint: 'yes', title: 5 } }))
    expect(tools).toHaveLength(1)
    expect(tools[0]?.annotations?.readOnlyHint).toBeUndefined()
  })

  it('keeps the first of two descriptors that share a name', () => {
    const { tools, dropped } = parse(descriptor({ description: 'first' }), descriptor({ description: 'second' }))
    expect(tools.map((tool) => tool.description)).toEqual(['first'])
    expect(dropped).toBe(1)
  })

  it('stops at the per-surface tool cap', () => {
    const many = Array.from({ length: espLimits.toolsPerSurface + 10 }, (_, index) =>
      descriptor({ name: `tool_${index}` }),
    )
    expect(parse(...many).tools).toHaveLength(espLimits.toolsPerSurface)
  })

  it('keeps a descriptor whose inputSchema key is __proto__ as plain data', () => {
    const { tools } = parse(descriptor({ inputSchema: JSON.parse('{"__proto__":{"polluted":true}}') }))
    expect(tools).toHaveLength(1)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})
