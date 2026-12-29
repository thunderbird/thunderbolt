/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { AgentTool } from '@earendil-works/pi-agent-core'
import { describe, expect, it } from 'bun:test'
import { repairToolArguments, repeatedFailureLimit, withArgumentRepair } from './argument-repair.ts'

const bashSchema = {
  type: 'object',
  properties: { command: { type: 'string' }, timeout: { type: 'number' } },
  required: ['command'],
  additionalProperties: false,
}

const officeSchema = {
  type: 'object',
  properties: {
    script: { type: 'string' },
    inputs: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] },
    edit: { anyOf: [{ type: 'object' }, { type: 'null' }] },
  },
  required: ['script'],
  additionalProperties: false,
}

const skillSchema = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    label: { type: 'string' },
    description: { type: 'string' },
    instruction: { type: 'string' },
  },
  required: ['name', 'label', 'instruction'],
  additionalProperties: false,
}

describe('repairToolArguments', () => {
  it('renames the one unknown property to the one missing required property', () => {
    expect(repairToolArguments(bashSchema, { cmd: 'wc -c < notes.txt' })).toEqual({ command: 'wc -c < notes.txt' })
  })

  it('does not rename a value of the wrong kind', () => {
    expect(repairToolArguments(bashSchema, { cmd: 42 })).toEqual({})
  })

  it('does not rename when the match is ambiguous', () => {
    expect(repairToolArguments(bashSchema, { cmd: 'ls', shell: 'bash' })).toEqual({})
  })

  it('decodes JSON strings where the schema expects an array or object', () => {
    expect(
      repairToolArguments(officeSchema, { script: 'main()', inputs: '["notes.docx"]', edit: '{"scriptId":"a"}' }),
    ).toEqual({ script: 'main()', inputs: ['notes.docx'], edit: { scriptId: 'a' } })
  })

  it('leaves a string that is not valid JSON for validation to report', () => {
    const args = { script: 'main()', edit: "{'scriptId': 'a'}" }
    expect(repairToolArguments(officeSchema, args)).toBe(args)
  })

  it('drops properties the schema forbids', () => {
    expect(
      repairToolArguments(skillSchema, {
        name: 'haiku-mode',
        label: 'Haiku Mode',
        instruction: 'Answer in haiku form',
        newName: '',
      }),
    ).toEqual({ name: 'haiku-mode', label: 'Haiku Mode', instruction: 'Answer in haiku form' })
  })

  it('keeps unknown properties when the schema allows them', () => {
    const open = { ...bashSchema, additionalProperties: true }
    expect(repairToolArguments(open, { command: 'ls', extra: 1 })).toEqual({ command: 'ls', extra: 1 })
  })

  it('returns valid arguments unchanged, as the same object', () => {
    const args = { command: 'ls', timeout: 5 }
    expect(repairToolArguments(bashSchema, args)).toBe(args)
    expect(repairToolArguments(bashSchema, 'not an object')).toBe('not an object')
  })
})

describe('withArgumentRepair', () => {
  it('repairs after the tool’s own argument shim', () => {
    const tool = {
      name: 'bash',
      label: 'bash',
      description: '',
      parameters: bashSchema,
      prepareArguments: (args: unknown) => ({ ...(args as object), cmd: 'ls -la' }),
      execute: async () => ({ content: [], details: undefined }),
    } as unknown as AgentTool
    expect(withArgumentRepair(tool).prepareArguments?.({})).toEqual({ command: 'ls -la' })
  })

  const bashTool = () =>
    withArgumentRepair({
      name: 'bash',
      label: 'bash',
      description: '',
      parameters: bashSchema,
      execute: async () => ({ content: [], details: undefined }),
    } as unknown as AgentTool)

  it('replaces the validation error with the problem and the call shape to copy', () => {
    const prepare = bashTool().prepareArguments!
    expect(() => prepare({ command: 5, timeout: 'soon', extra: 1 })).toThrow(
      /bash was not run because its arguments are invalid:[\s\S]*Call it again with arguments shaped like bash \{"command":"…"\} \(optional: timeout\)\./,
    )
  })

  it('leaves out the echo of the arguments that small models copy back', () => {
    const prepare = bashTool().prepareArguments!
    expect(() => prepare({ timeout: 1 })).not.toThrow(/Received arguments/)
  })

  it('tells the model to stop after the same invalid call repeats', () => {
    const prepare = bashTool().prepareArguments!
    for (let attempt = 1; attempt < repeatedFailureLimit; attempt++) {
      expect(() => prepare({ timeout: 1 })).toThrow(/was not run/)
    }
    expect(() => prepare({ timeout: 1 })).toThrow(
      `You have called bash with these same invalid arguments ${repeatedFailureLimit} times. Stop calling it this way.`,
    )
  })

  it('starts the count over when the arguments change or a call succeeds', () => {
    const prepare = bashTool().prepareArguments!
    prepare({ command: 'ls' })
    expect(() => prepare({ timeout: 1 })).toThrow(/was not run/)
    expect(() => prepare({ timeout: 2 })).toThrow(/was not run/)
    expect(prepare({ command: 'ls' })).toEqual({ command: 'ls' })
    expect(() => prepare({ timeout: 1 })).toThrow(/was not run/)
    expect(() => prepare({ timeout: 1 })).toThrow(/was not run/)
  })
})
