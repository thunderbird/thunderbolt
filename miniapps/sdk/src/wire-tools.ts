/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Between WebMCP's `Tool` objects and the descriptors and results the bridge
 * sends to Thunderbolt.
 *
 * WebMCP accepts names and schemas a model provider does not. The host drops
 * those during discovery and warns in its own console, which an app author
 * never sees, so the bridge filters them here and reports why on the app's
 * side instead.
 */

import type { Tool } from './webmcp'

/**
 * Longest tool name Thunderbolt accepts.
 *
 * Tighter than WebMCP's 128 because the host prefixes the name with `app_`, and
 * OpenAI caps the prefixed name at 64 and allows no dots. A name over that does
 * not cost one tool, it gets the whole model request rejected.
 */
export const maxHostToolNameLength = 60

/**
 * Longest serialised `inputSchema` Thunderbolt accepts.
 *
 * Mirrors `maxToolSchemaChars` in `shared/mini-app-protocol.ts`, which this SDK
 * cannot import: it is meant to drop into an app with no dependency on the
 * Thunderbolt repo.
 */
export const maxHostToolSchemaChars = 8_192

const hostToolNamePattern = /^[a-zA-Z0-9_-]+$/

/** A tool descriptor as `tools/list` carries it. Descriptors only, never callbacks. */
export type WireToolDescriptor = {
  name: string
  description: string
  inputSchema: object
  annotations: { readOnlyHint: boolean; title?: string }
}

/** A `tools/call` result as the wire carries it: one string. */
export type WireToolResult = { content: string; isError?: boolean }

/** Why the host would refuse this tool, or null when it would take it. */
const hostRejection = (tool: Tool): string | null => {
  if (tool.name.length > maxHostToolNameLength || !hostToolNamePattern.test(tool.name)) {
    return `its name must be 1-${maxHostToolNameLength} characters of [a-zA-Z0-9_-] for model providers`
  }
  const schemaLength = JSON.stringify(tool.inputSchema).length
  if (schemaLength > maxHostToolSchemaChars) {
    return `its inputSchema is ${schemaLength} characters, over the ${maxHostToolSchemaChars}-character limit`
  }
  return null
}

/**
 * The tools Thunderbolt can offer the model, and the ones it cannot.
 *
 * A tool without natural language properties is skipped silently: WebMCP says
 * such a tool is not exposed to agents, so leaving it out is the intended
 * behavior rather than a mistake to report.
 */
export const toWireDescriptors = (
  tools: readonly Tool[],
): { descriptors: WireToolDescriptor[]; rejected: { name: string; reason: string }[] } => {
  const exposed = tools.filter((tool) => tool.description !== '' && tool.inputSchema !== null)
  const rejected = exposed.flatMap((tool) => {
    const reason = hostRejection(tool)
    return reason ? [{ name: tool.name, reason }] : []
  })
  const rejectedNames = new Set(rejected.map(({ name }) => name))
  const descriptors = exposed
    .filter((tool) => !rejectedNames.has(tool.name))
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema as object,
      annotations: {
        readOnlyHint: tool.annotations?.readOnlyHint ?? false,
        ...(tool.title ? { title: tool.title } : {}),
      },
    }))
  return { descriptors, rejected }
}

/**
 * The model-readable text of a result `executeTool` resolved with.
 *
 * `executeTool` resolves to `JSON.stringify` of whatever the tool returned. A
 * tool that returned a string would otherwise reach the model wrapped in
 * quotes with its newlines escaped, so a string is unwrapped; anything else is
 * passed on as the JSON text, which a model reads well.
 */
export const toWireResult = (serialized: string): WireToolResult => {
  const value: unknown = JSON.parse(serialized)
  return { content: typeof value === 'string' ? value : serialized }
}

/**
 * The error result for a call that did not produce a value.
 *
 * Named by the `DOMException` WebMCP rejects with, because that is all a
 * caller learns, natively or through the shim: a tool that throws surfaces as
 * `OperationError` with its own message withheld.
 *
 * `OperationError` also covers a tool that ran and returned nothing (WebMCP
 * rejects a result with no JSON form), so the text claims neither a crash nor
 * that nothing happened.
 */
export const toWireError = (name: string, error: unknown): WireToolResult => {
  const kind = error instanceof DOMException ? error.name : null
  if (kind === 'NotFoundError') {
    return { content: `No tool named "${name}" is registered.`, isError: true }
  }
  if (kind === 'OperationError') {
    return { content: `The ${name} tool threw an error or returned no value.`, isError: true }
  }
  const message = error instanceof Error ? error.message : String(error)
  return { content: `The ${name} tool could not run: ${message}`, isError: true }
}
