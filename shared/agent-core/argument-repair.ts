/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Repair the common, unambiguous ways small models get tool arguments wrong,
 * before Pi validates them. A model that gets a validation error tends to send
 * the same arguments again, so one wrong property name (`{"cmd": …}` for
 * `bash`) can loop for dozens of calls. Each repair follows from the tool's own
 * schema and never guesses between options.
 */

import type { AgentTool } from '@earendil-works/pi-agent-core'
import { validateToolArguments } from '@earendil-works/pi-ai'
import { describeCallShape, type JsonSchema } from './call-shape.ts'

type JsonKind = 'string' | 'number' | 'boolean' | 'array' | 'object' | 'null'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const kindOf = (value: unknown): JsonKind => {
  if (value === null) {
    return 'null'
  }
  if (Array.isArray(value)) {
    return 'array'
  }
  return typeof value as JsonKind
}

/** The kinds a schema accepts, through `anyOf`/`oneOf`; empty when it doesn't say. */
const acceptedKinds = (schema: JsonSchema): Set<string> => {
  const own = schema.type === undefined ? [] : typeof schema.type === 'string' ? [schema.type] : schema.type
  const nested = [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])].flatMap((member) => [...acceptedKinds(member)])
  return new Set([...own, ...nested].map((kind) => (kind === 'integer' ? 'number' : kind)))
}

/** Whether `schema` accepts `value`'s kind, or says nothing about kinds. */
const fitsKind = (schema: JsonSchema, value: unknown): boolean => {
  const kinds = acceptedKinds(schema)
  return kinds.size === 0 || kinds.has(kindOf(value))
}

/** A JSON-encoded array or object in a string, decoded, when the schema wants the structure and not the string. */
const decodeStructured = (schema: JsonSchema, value: unknown): unknown => {
  if (typeof value !== 'string' || fitsKind(schema, value)) {
    return value
  }
  try {
    const decoded: unknown = JSON.parse(value)
    return (Array.isArray(decoded) || isRecord(decoded)) && fitsKind(schema, decoded) ? decoded : value
  } catch {
    return value
  }
}

/**
 * Repair tool-call arguments against the tool's parameter schema:
 * - a string holding JSON is decoded where the schema expects an array or object
 *   (`"inputs": "[]"`);
 * - when exactly one required property is missing and exactly one property the
 *   schema doesn't define is present, with a fitting value, it is renamed
 *   (`cmd` to `command`);
 * - other undefined properties are dropped when the schema forbids them.
 *
 * @param schema - the tool's parameter schema
 * @param args - the raw arguments from the model
 * @returns the repaired arguments, or `args` itself when nothing needed repair
 */
export const repairToolArguments = (schema: JsonSchema, args: unknown): unknown => {
  const properties = schema.properties
  if (!isRecord(args) || !properties) {
    return args
  }
  const unknownKeys = Object.keys(args).filter((key) => !(key in properties))
  const missing = (schema.required ?? []).filter((key) => !(key in args))
  const renamed =
    missing.length === 1 && unknownKeys.length === 1 ? { from: unknownKeys[0], to: missing[0] } : undefined
  const renamedValue = renamed && decodeStructured(properties[renamed.to], args[renamed.from])
  const rename = renamed && fitsKind(properties[renamed.to], renamedValue) ? renamed : undefined
  const keepsUnknown = schema.additionalProperties !== false
  const entries = Object.entries(args).flatMap(([key, value]): [string, unknown][] => {
    if (key === rename?.from) {
      return [[rename.to, renamedValue]]
    }
    if (!(key in properties)) {
      return keepsUnknown ? [[key, value]] : []
    }
    return [[key, decodeStructured(properties[key], value)]]
  })
  const changed = entries.length !== Object.keys(args).length || entries.some(([key, value]) => args[key] !== value)
  return changed ? Object.fromEntries(entries) : args
}

/** Failed calls in a row, with the same arguments, after which the model is told to stop retrying. */
export const repeatedFailureLimit = 3

/** The first lines of Pi's validation error, without its echo of the arguments. */
const validationProblems = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error))
    .split('\n\nReceived arguments:')[0]
    .split('\n')
    .slice(1)
    .join('\n')

/**
 * Give `tool` {@link repairToolArguments}, after any argument shim of its own,
 * and replace Pi's validation errors with ones a small model can act on.
 *
 * Pi's own error lists schema paths and echoes the arguments back, and small
 * models answer it by sending the same call again. The replacement names what
 * was wrong and shows the call's shape to copy. After
 * {@link repeatedFailureLimit} identical failed calls in a row, it tells the
 * model to stop calling the tool that way: Pi skips the `tool_result` hook for
 * calls that fail validation, so this is the one place such a loop is visible.
 *
 * @param tool - the tool to wrap
 */
export const withArgumentRepair = <T extends Pick<AgentTool, 'name' | 'parameters' | 'prepareArguments'>>(
  tool: T,
): T => {
  const ownShim = tool.prepareArguments
  const failures = { key: '', count: 0 }
  return {
    ...tool,
    prepareArguments: (args: unknown) => {
      const repaired = repairToolArguments(tool.parameters as JsonSchema, ownShim ? ownShim(args) : args)
      try {
        validateToolArguments(tool as never, {
          type: 'toolCall',
          id: '',
          name: tool.name,
          arguments: repaired as never,
        })
      } catch (error) {
        const key = JSON.stringify(repaired)
        failures.count = failures.key === key ? failures.count + 1 : 1
        failures.key = key
        const shape = describeCallShape(tool.name, tool.parameters as JsonSchema)
        if (failures.count >= repeatedFailureLimit) {
          throw new Error(
            `You have called ${tool.name} with these same invalid arguments ${failures.count} times. Stop calling it this way. Either call it with different arguments, shaped like ${shape}, or answer the user with what you have.`,
          )
        }
        throw new Error(
          `${tool.name} was not run because its arguments are invalid:\n${validationProblems(error)}\nCall it again with arguments shaped like ${shape}.`,
        )
      }
      failures.count = 0
      failures.key = ''
      return repaired
    },
  }
}
