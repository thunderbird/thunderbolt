/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * `useRegisterTool` against the installed shim, rendered with React for real:
 * what it registers, when it re-registers, and that `execute` sees the latest
 * render without re-registering.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { useRegisterTool } from './use-register-tool'
import { installWebMcp, resetWebMcpForTests, type ToolManagerRegisterToolOptions, type ToolManagerTool } from './webmcp'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type HookProps = {
  tool: ToolManagerTool
  options?: Pick<ToolManagerRegisterToolOptions, 'exposedTo'> & { enabled?: boolean }
}

const Harness = ({ tool, options }: HookProps) => {
  useRegisterTool(tool, options)
  return null
}

const tool = (overrides: Partial<ToolManagerTool> & { description?: string } = {}): ToolManagerTool => ({
  name: overrides.name ?? 'act',
  naturalLanguageProperties: overrides.naturalLanguageProperties ?? {
    description: overrides.description ?? 'Acts.',
    inputSchema: { type: 'object', properties: {} },
    outputSchema: { type: 'string' },
  },
  execute: overrides.execute ?? (() => 'done'),
})

let root: Root
let container: HTMLElement

/** Render, then let the async registration and its queued `toolchange` settle. */
const render = async (props: HookProps) => {
  await act(async () => {
    root.render(createElement(Harness, props))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

const listed = async () =>
  (await installWebMcp().modelContext.getTools()).map(({ name, description }) => ({ name, description }))

const run = async (name: string) => {
  const { modelContext } = installWebMcp()
  const found = (await modelContext.getTools()).find((entry) => entry.name === name)
  if (!found) {
    throw new Error(`${name} is not registered`)
  }
  return modelContext.executeTool(found, {})
}

beforeEach(() => {
  resetWebMcpForTests()
  installWebMcp()
  container = document.createElement('div')
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  resetWebMcpForTests()
})

describe('useRegisterTool', () => {
  it('registers the tool on mount and unregisters it on unmount', async () => {
    await render({ tool: tool() })
    expect(await listed()).toEqual([{ name: 'act', description: 'Acts.' }])

    await act(async () => root.unmount())
    expect(await listed()).toEqual([])
    root = createRoot(container)
  })

  it('runs the latest render’s execute without re-registering', async () => {
    await render({ tool: tool({ execute: () => 'first' }) })
    const [before] = await installWebMcp().modelContext.getTools()

    await render({ tool: tool({ execute: () => 'second' }) })

    // A Tool refers to one registration, so it still runs only if nothing re-registered.
    expect(await installWebMcp().modelContext.executeTool(before!, {})).toBe(JSON.stringify('second'))
    expect(await run('act')).toBe(JSON.stringify('second'))
  })

  it('re-registers when the natural language properties change', async () => {
    await render({ tool: tool({ description: 'Old.' }) })
    const [before] = await installWebMcp().modelContext.getTools()

    await render({ tool: tool({ description: 'New.' }) })

    expect(await listed()).toEqual([{ name: 'act', description: 'New.' }])
    await expect(installWebMcp().modelContext.executeTool(before!, {})).rejects.toEqual(
      expect.objectContaining({ name: 'NotFoundError' }),
    )
  })

  it('re-registers under a new name, dropping the old one', async () => {
    await render({ tool: tool({ name: 'first' }) })
    await render({ tool: tool({ name: 'second' }) })
    expect((await listed()).map(({ name }) => name)).toEqual(['second'])
  })

  it('re-registers when exposedTo changes', async () => {
    await render({ tool: tool(), options: { exposedTo: ['https://a.example'] } })
    const [before] = await installWebMcp().modelContext.getTools()

    await render({ tool: tool(), options: { exposedTo: ['https://b.example'] } })

    await expect(installWebMcp().modelContext.executeTool(before!, {})).rejects.toEqual(
      expect.objectContaining({ name: 'NotFoundError' }),
    )
    expect((await listed()).map(({ name }) => name)).toEqual(['act'])
  })

  it('keeps the tool unregistered while enabled is false', async () => {
    await render({ tool: tool(), options: { enabled: false } })
    expect(await listed()).toEqual([])

    await render({ tool: tool(), options: { enabled: true } })
    expect((await listed()).map(({ name }) => name)).toEqual(['act'])

    await render({ tool: tool(), options: { enabled: false } })
    expect(await listed()).toEqual([])
  })

  it('reports a registration the API refuses', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => {})
    await installWebMcp().toolManager.registerTool(tool(), { signal: new AbortController().signal })

    await render({ tool: tool() })

    expect(error).toHaveBeenCalledWith('[thunderbolt] Tool "act" was not registered:', expect.anything())
    expect((error.mock.calls[0]?.[1] as DOMException).name).toBe('InvalidStateError')
    error.mockRestore()
  })

  it('stays quiet when the registration is aborted by its own cleanup', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => {})

    // Unmount before the registration settles: the abort rejects it, by design.
    await act(async () => {
      root.render(createElement(Harness, { tool: tool() }))
      root.unmount()
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(error).not.toHaveBeenCalled()
    expect(await listed()).toEqual([])
    root = createRoot(container)
    error.mockRestore()
  })

  it('reports, rather than throws, a descriptor with no JSON form', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => {})
    const unserialisable = tool({
      naturalLanguageProperties: { description: 'Acts.', inputSchema: { big: BigInt(1) }, outputSchema: {} },
    })

    await render({ tool: unserialisable })
    await render({ tool: unserialisable })

    expect(await listed()).toEqual([])
    expect(error).toHaveBeenCalledTimes(1)
    error.mockRestore()
  })
})
