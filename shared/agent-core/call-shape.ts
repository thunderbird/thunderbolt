/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * One-line descriptions of how to call a tool, written from its parameter
 * schema, for error messages. Small models copy an example far more reliably
 * than they read a schema.
 */

/** The part of a JSON Schema the call shape reads. */
export type JsonSchema = {
  readonly type?: string | readonly string[]
  readonly properties?: Readonly<Record<string, JsonSchema>>
  readonly required?: readonly string[]
  readonly additionalProperties?: boolean | JsonSchema
  readonly anyOf?: readonly JsonSchema[]
  readonly oneOf?: readonly JsonSchema[]
}

const placeholders: Readonly<Record<string, unknown>> = {
  string: '…',
  number: 0,
  integer: 0,
  boolean: false,
  array: [],
  object: {},
}

/** The first non-null kind a schema names, through `anyOf`/`oneOf`. */
const firstKind = (schema: JsonSchema): string | undefined => {
  const own = (typeof schema.type === 'string' ? [schema.type] : (schema.type ?? [])).filter((kind) => kind !== 'null')
  return own[0] ?? [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])].map(firstKind).find(Boolean)
}

/**
 * How to call a tool: its required arguments as an example JSON object, then
 * the names of its optional ones. For example
 * `bash {"command":"…"} (optional: timeout)`.
 *
 * @param name - the tool's name
 * @param schema - the tool's parameter schema
 */
export const describeCallShape = (name: string, schema: JsonSchema | undefined): string => {
  const properties = schema?.properties ?? {}
  const required = (schema?.required ?? []).filter((key) => key in properties)
  const optional = Object.keys(properties).filter((key) => !required.includes(key))
  const example = Object.fromEntries(
    required.map((key) => [key, placeholders[firstKind(properties[key]) ?? 'string'] ?? '…']),
  )
  const optionalNote = optional.length ? ` (optional: ${optional.join(', ')})` : ''
  return `${name} ${JSON.stringify(example)}${optionalNote}`
}
