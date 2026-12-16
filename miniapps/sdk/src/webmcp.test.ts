/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * WebMCP: the contract suite against each implementation, then the install
 * rules that decide which implementation a page gets.
 *
 * Native WebMCP only runs where the runtime has it. Chromium ships it behind an
 * origin trial, and neither happy-dom nor the Playwright build this repo pins
 * implements this draft, so today the native run is skipped. Preservation of a
 * native implementation is tested with a stand-in instead: what can go wrong
 * there is shape, not behavior (mistaking something for native, replacing it,
 * or missing it), and a fake with the right shape exercises all three.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'

import { describeWebMcpContract, onlyTool } from './webmcp.contract'
import {
  createWebMcpShim,
  exposedToHost,
  installWebMcp,
  nativeWebMcp,
  resetWebMcpForTests,
  type ModelContext,
  type ToolManager,
} from './webmcp'

type Globals = { toolManager?: unknown; modelContext?: unknown; permissionsPolicy?: unknown; featurePolicy?: unknown }
const win = window as unknown as Globals
const doc = document as unknown as Globals

const native = nativeWebMcp()

describeWebMcpContract('shim', () => ({ webMcp: createWebMcpShim(), cleanup: () => {} }))

describe.skipIf(native === null)('native', () => {
  describeWebMcpContract('native', () => ({ webMcp: native!, cleanup: () => {} }))
})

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

/**
 * Sets a global the way the browser itself defines one: an accessor whose
 * getter is native code. A bound function stringifies as native code, which is
 * what tells a browser attribute from a script polyfill's property.
 */
const setBrowserAttribute = (target: object, key: string, value: unknown) =>
  Object.defineProperty(target, key, { get: (() => value).bind(null), configurable: true })

const clearGlobals = () => {
  delete win.toolManager
  delete doc.modelContext
  delete doc.permissionsPolicy
  delete doc.featurePolicy
}

/** A permissions policy answering for `tools` the way a framed document's would. */
const toolsPolicy = (allowed: boolean) => ({ allowsFeature: (feature: string) => feature !== 'tools' || allowed })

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

  it('keeps native WebMCP when the permissions policy allows tools', () => {
    const toolManager = fakeNativeToolManager()
    const modelContext = fakeNativeModelContext()
    setGlobal(window, 'toolManager', toolManager)
    setGlobal(document, 'modelContext', modelContext)
    setGlobal(document, 'permissionsPolicy', toolsPolicy(true))

    expect(installWebMcp()).toEqual({ toolManager, modelContext, native: true })
  })

  it.each(['permissionsPolicy', 'featurePolicy'])(
    'puts the shim in both slots when %s denies tools, as in a Mini App frame',
    async (policyName) => {
      const warn = spyOn(console, 'warn').mockImplementation(() => {})
      setBrowserAttribute(window, 'toolManager', fakeNativeToolManager())
      setBrowserAttribute(document, 'modelContext', fakeNativeModelContext())
      setGlobal(document, policyName, toolsPolicy(false))

      const webMcp = installWebMcp()

      expect(webMcp.native).toBe(false)
      expect(win.toolManager).toBe(webMcp.toolManager)
      expect(doc.modelContext).toBe(webMcp.modelContext)
      expect(warn).not.toHaveBeenCalled()

      const controller = new AbortController()
      await (win.toolManager as ToolManager).registerTool(
        {
          name: 'framed',
          naturalLanguageProperties: { description: 'Framed.', inputSchema: {}, outputSchema: {} },
          execute: () => 'ran',
        },
        { signal: controller.signal },
      )
      const modelContext = doc.modelContext as ModelContext
      expect(await modelContext.executeTool(await onlyTool(modelContext))).toBe('"ran"')
      controller.abort()
      warn.mockRestore()
    },
  )

  it('replaces an earlier-draft document.modelContext too when tools are denied', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    setBrowserAttribute(
      document,
      'modelContext',
      Object.assign(fakeNativeModelContext(), { registerTool: async () => {} }),
    )
    setGlobal(document, 'permissionsPolicy', toolsPolicy(false))

    const webMcp = installWebMcp()

    expect(doc.modelContext).toBe(webMcp.modelContext)
    expect(win.toolManager).toBe(webMcp.toolManager)
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('keeps a working script polyfill when tools are denied, since the policy does not block it', () => {
    const toolManager = fakeNativeToolManager()
    const modelContext = fakeNativeModelContext()
    setGlobal(window, 'toolManager', toolManager)
    setGlobal(document, 'modelContext', modelContext)
    setGlobal(document, 'permissionsPolicy', toolsPolicy(false))

    expect(installWebMcp()).toEqual({ toolManager, modelContext, native: true })
    expect(win.toolManager).toBe(toolManager)
    expect(doc.modelContext).toBe(modelContext)
  })

  it('displaces only the browser half when a polyfill holds the other and tools are denied', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const polyfill = { someOtherLibrary: true }
    setGlobal(window, 'toolManager', polyfill)
    setBrowserAttribute(document, 'modelContext', fakeNativeModelContext())
    setGlobal(document, 'permissionsPolicy', toolsPolicy(false))

    const webMcp = installWebMcp()

    expect(win.toolManager).toBe(polyfill)
    expect(doc.modelContext).toBe(webMcp.modelContext)
    expect(String(warn.mock.calls[0]?.[0])).toContain('window.toolManager')
    warn.mockRestore()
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

describe('exposedToHost', () => {
  it('names an https host by its origin', () => {
    expect(exposedToHost('https://thunderbolt.example/chat?x=1')).toEqual(['https://thunderbolt.example'])
  })

  it('names a loopback host, which the draft trusts over http', () => {
    expect(exposedToHost('http://localhost:1420')).toEqual(['http://localhost:1420'])
    expect(exposedToHost('http://127.0.0.1:8080')).toEqual(['http://127.0.0.1:8080'])
  })

  it('leaves out a plain-http host and anything that is not a URL', () => {
    expect(exposedToHost('http://thunderbolt.lan')).toEqual([])
    expect(exposedToHost('not a url')).toEqual([])
  })

  it('leaves out the desktop app, whose origin is opaque', async () => {
    expect(exposedToHost('tauri://localhost')).toEqual([])

    const { toolManager, modelContext } = createWebMcpShim()
    await toolManager.registerTool(
      {
        name: 'desktop',
        naturalLanguageProperties: { description: 'Acts.', inputSchema: {}, outputSchema: {} },
        execute: () => 'done',
      },
      { signal: new AbortController().signal, exposedTo: exposedToHost('tauri://localhost') },
    )
    expect((await modelContext.getTools()).map(({ name }) => name)).toEqual(['desktop'])
  })

  it('lets a self-hosted plain-http Thunderbolt register tools', async () => {
    const { toolManager, modelContext } = createWebMcpShim()
    const tool = (name: string) => ({
      name,
      naturalLanguageProperties: { description: 'Acts.', inputSchema: {}, outputSchema: {} },
      execute: () => 'done',
    })
    const signal = new AbortController().signal

    await expect(
      toolManager.registerTool(tool('named'), { signal, exposedTo: ['http://thunderbolt.lan'] }),
    ).rejects.toEqual(expect.objectContaining({ name: 'SecurityError' }))
    await toolManager.registerTool(tool('helper'), { signal, exposedTo: exposedToHost('http://thunderbolt.lan') })

    expect((await modelContext.getTools()).map(({ name }) => name)).toEqual(['helper'])
  })
})
