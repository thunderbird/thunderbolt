/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** The browser's own WebMCP globals, read before the SDK can install anything. */
export type WebMcpBefore = { toolManager?: unknown; modelContext?: unknown }

/** One check's outcome. `detail` says why it failed or was skipped. */
export type CheckResult = { name: string; status: 'pass' | 'fail' | 'skip'; detail?: string }

/** What the check page puts on `window`: the recorded globals in, the results out. */
export type CheckWindow = Window & { webMcpBefore: WebMcpBefore; webMcpChecks: Promise<CheckResult[]> }

/**
 * Records the browser's globals on `window.webMcpBefore`. Runs as an inline
 * classic script, which executes before any module script, so the SDK has not
 * installed its shim yet.
 */
export const recordBeforeScript =
  'window.webMcpBefore = { toolManager: window.toolManager, modelContext: document.modelContext }'

const methodsOf = (candidate: unknown, names: string[]): string[] =>
  names.filter((name) => typeof (candidate as Record<string, unknown>)[name] === 'function')

/**
 * What the browser exposed, in words, for a skip reason and a CI summary.
 *
 * Structural rather than a draft name: the point is to show what changed when
 * a browser update moves the API, and a guessed draft label could be wrong.
 */
export const describeSurface = ({ toolManager, modelContext }: WebMcpBefore): string => {
  if (toolManager === undefined && modelContext === undefined) {
    return 'no native WebMCP: neither window.toolManager nor document.modelContext exists'
  }
  const parts = [
    toolManager === undefined
      ? 'no window.toolManager'
      : `window.toolManager with ${methodsOf(toolManager, ['registerTool']).join(', ') || 'no registerTool'}`,
    modelContext === undefined
      ? 'no document.modelContext'
      : `document.modelContext with ${methodsOf(modelContext, ['registerTool', 'getTools', 'executeTool']).join(', ') || 'none of registerTool, getTools, executeTool'}`,
  ]
  const earlierDraft = toolManager === undefined && methodsOf(modelContext, ['registerTool']).length > 0
  return `${earlierDraft ? 'an earlier WebMCP draft: ' : ''}${parts.join('; ')}`
}
