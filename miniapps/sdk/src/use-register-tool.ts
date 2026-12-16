/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

'use client'

import { useEffect, useRef } from 'react'
import { installWebMcp, type ToolManagerRegisterToolOptions, type ToolManagerTool } from './webmcp'

/**
 * A comparable string for what a registration publishes, or a sentinel when the
 * descriptor has no JSON form. `execute` is left out: it is a new closure every
 * render, and re-registering on each one would make the host re-list tools on
 * every keystroke.
 */
const registrationKey = (tool: ToolManagerTool, exposedTo: readonly string[]): string => {
  try {
    return JSON.stringify([tool.name, tool.naturalLanguageProperties ?? null, exposedTo])
  } catch {
    // `registerTool` rejects such a descriptor and logs why; there is nothing to re-run for.
    return `unserializable:${tool.name}`
  }
}

/**
 * Register a WebMCP tool for as long as the component is mounted.
 *
 * A thin wrapper over `window.toolManager.registerTool()`, which stays the
 * canonical API: the same `tool` object works there unchanged. What this adds
 * is React lifecycle. The tool is unregistered on unmount, re-registered only
 * when its name, natural language properties or `exposedTo` change, and its
 * `execute` always runs the latest render's closure, so it sees current state.
 *
 * Pass `enabled: false` to keep a tool unregistered, for example until the data
 * it acts on has loaded.
 *
 * Always return a value from `execute` (a sentence for the model works). A
 * tool that returns nothing is reported as failed, even though it ran: WebMCP
 * rejects a result with no JSON form, and `undefined` has none.
 */
export const useRegisterTool = (
  tool: ToolManagerTool,
  options: Pick<ToolManagerRegisterToolOptions, 'exposedTo'> & { enabled?: boolean } = {},
): void => {
  const { exposedTo = [], enabled = true } = options
  const toolRef = useRef(tool)
  toolRef.current = tool
  const exposedToRef = useRef(exposedTo)
  exposedToRef.current = exposedTo
  const key = registrationKey(tool, exposedTo)

  useEffect(() => {
    if (!enabled) {
      return
    }
    const controller = new AbortController()
    const { name, naturalLanguageProperties } = toolRef.current
    const register = async () => {
      try {
        await installWebMcp().toolManager.registerTool(
          {
            name,
            naturalLanguageProperties,
            execute: (input, callOptions) => toolRef.current.execute(input, callOptions),
          },
          { signal: controller.signal, exposedTo: exposedToRef.current },
        )
      } catch (error) {
        // Aborting rejects the registration promise by design; only a refusal is news.
        if (!controller.signal.aborted) {
          console.error(`[thunderbolt] Tool "${name}" was not registered:`, error)
        }
      }
    }
    void register()
    return () => controller.abort()
  }, [key, enabled])
}
