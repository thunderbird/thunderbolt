/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * WebMCP: the contract suite against each implementation, then the install
 * rules that decide which implementation a page gets.
 *
 * This file runs the contract against the shim only: happy-dom has no WebMCP,
 * so a native run here could never happen. The native run is
 * `scripts/webmcp-browser-check.ts` (`bun run test:webmcp:browser`), which
 * runs the same suite in Chrome for Testing Stable and Canary with
 * `--enable-features=WebMCP`, on PRs that touch `miniapps/sdk/**` and nightly.
 * It skips, naming what the browser exposed, until Chrome implements the
 * draft this SDK targets.
 *
 * Preservation of a native implementation is tested here with a stand-in:
 * what can go wrong there is shape, not behavior (mistaking something for
 * native, replacing it, or missing it), and a fake with the right shape
 * exercises all three.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'

import { describeWebMcpContract, onlyTool } from './webmcp.contract'
import {
  createWebMcpShim,
  installWebMcp,
  nativeWebMcp,
  resetWebMcpForTests,
  type ModelContext,
  type ToolManager,
} from './webmcp'

type Globals = { toolManager?: unknown; modelContext?: unknown }
const win = window as unknown as Globals
const doc = document as unknown as Globals

describeWebMcpContract('shim', () => ({ webMcp: createWebMcpShim(), cleanup: () => {} }))

describe('shim executeTool', () => {
  it('detaches from a reused caller signal once each call settles', async () => {
    const { toolManager, modelContext } = createWebMcpShim()
    const registration = new AbortController()
    await toolManager.registerTool(
      {
        name: 'quick',
        naturalLanguageProperties: { description: 'Quick.', inputSchema: {}, outputSchema: {} },
        execute: () => 'done',
      },
      { signal: registration.signal },
    )
    const tool = await onlyTool(modelContext)
    const caller = new AbortController()
    const add = spyOn(caller.signal, 'addEventListener')
    const remove = spyOn(caller.signal, 'removeEventListener')

    await modelContext.executeTool(tool, {}, { signal: caller.signal })
    await modelContext.executeTool(tool, {}, { signal: caller.signal })

    expect(remove).toHaveBeenCalledTimes(add.mock.calls.length)
    registration.abort()
  })
})

/** A stand-in for a browser implementation: the right shape, and not one of ours. */
const fakeNativeToolManager = (): ToolManager =>
  Object.assign(new EventTarget(), { registerTool: async () => {}, waitForToolsUntil: () => {} })

const fakeNativeModelContext = (): ModelContext =>
  Object.assign(new EventTarget(), { getTools: async () => [], executeTool: async () => '""' })

/** Sets a global the way a browser attribute reads: present, and not ours. */
const setGlobal = (target: object, key: string, value: unknown) =>
  Object.defineProperty(target, key, { value, configurable: true, writable: true })

const clearGlobals = () => {
  delete win.toolManager
  delete doc.modelContext
}

beforeEach(() => {
  resetWebMcpForTests()
  clearGlobals()
})

afterEach(() => {
  resetWebMcpForTests()
  clearGlobals()
})

describe('installWebMcp', () => {
  it('installs both halves of the shim on a page that has neither', () => {
    const webMcp = installWebMcp()

    expect(webMcp.native).toBe(false)
    expect(win.toolManager).toBe(webMcp.toolManager)
    expect(doc.modelContext).toBe(webMcp.modelContext)
  })

  it('is idempotent', () => {
    expect(installWebMcp()).toBe(installWebMcp())
  })

  it('reads a tool registered on window.toolManager back through document.modelContext', async () => {
    installWebMcp()
    const controller = new AbortController()

    await (win.toolManager as ToolManager).registerTool(
      {
        name: 'ping',
        naturalLanguageProperties: { description: 'Ping.', inputSchema: {}, outputSchema: {} },
        execute: () => 'pong',
      },
      { signal: controller.signal },
    )

    const modelContext = doc.modelContext as ModelContext
    const tool = await onlyTool(modelContext)
    expect(await modelContext.executeTool(tool)).toBe('"pong"')
    controller.abort()
  })

  it('preserves and uses an existing native implementation', () => {
    const toolManager = fakeNativeToolManager()
    const modelContext = fakeNativeModelContext()
    setGlobal(window, 'toolManager', toolManager)
    setGlobal(document, 'modelContext', modelContext)

    const webMcp = installWebMcp()

    expect(webMcp).toEqual({ toolManager, modelContext, native: true })
    expect(win.toolManager).toBe(toolManager)
    expect(doc.modelContext).toBe(modelContext)
  })

  it('keeps a document.modelContext from an earlier draft, and installs window.toolManager beside it', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    // The pre-ToolManager draft: registration lived on document.modelContext.
    const earlierDraft = Object.assign(fakeNativeModelContext(), { registerTool: async () => {} })
    setGlobal(document, 'modelContext', earlierDraft)

    const webMcp = installWebMcp()

    expect(webMcp.native).toBe(false)
    expect(doc.modelContext).toBe(earlierDraft)
    expect(win.toolManager).toBe(webMcp.toolManager)
    expect(webMcp.modelContext).not.toBe(earlierDraft)
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('leaves an unusable window.toolManager alone and warns', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const occupant = { someOtherLibrary: true }
    setGlobal(window, 'toolManager', occupant)

    const webMcp = installWebMcp()

    expect(win.toolManager).toBe(occupant)
    expect(doc.modelContext).toBe(webMcp.modelContext)
    expect(String(warn.mock.calls[0]?.[0])).toContain('window.toolManager')
    warn.mockRestore()
  })

  it('adopts a shim another copy of this module installed', () => {
    const first = installWebMcp()
    resetWebMcpForTests({ keepGlobals: true })

    expect(installWebMcp()).toBe(first)
  })

  it('does not count the shim as native', () => {
    installWebMcp()

    expect(nativeWebMcp()).toBeNull()
  })
})
