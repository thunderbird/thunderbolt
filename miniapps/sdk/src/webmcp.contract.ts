/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The WebMCP contract, as one suite any implementation can be run against.
 *
 * Every case uses the same tool definitions and asserts what the pinned draft
 * says, never what the shim happens to do, so a failure against native means
 * the shim has drifted from the browser or the draft has moved. `webmcp.test.ts`
 * runs it against the shim under happy-dom. `scripts/webmcp-browser-check.ts`
 * runs it in Chrome, against the shim and against native WebMCP when the
 * browser has it, mapping `bun:test` to `scripts/webmcp-browser/bun-test.ts`.
 * Keep to the `bun:test` API that file provides, or the browser bundle fails.
 */

import { describe, expect, it, spyOn } from 'bun:test'

import type { ModelContext, NaturalLanguageProperties, Tool, ToolEvent, ToolManagerTool, WebMcp } from './webmcp'

const properties = (overrides: Partial<NaturalLanguageProperties> = {}): NaturalLanguageProperties => ({
  description: 'Echoes its input.',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  outputSchema: { type: 'object' },
  ...overrides,
})

/** One definition per behavior, shared by every implementation under test. */
const echoTool = (name = 'echo', overrides: Partial<NaturalLanguageProperties> = {}): ToolManagerTool => ({
  name,
  naturalLanguageProperties: properties(overrides),
  execute: (input: { text?: string }) => ({ echoed: input.text ?? null }),
})

/** The one tool registered, failing the test when there is not exactly one. */
export const onlyTool = async (modelContext: ModelContext): Promise<Tool> => {
  const tools = await modelContext.getTools()
  if (tools.length !== 1 || !tools[0]) {
    throw new Error(`expected exactly one tool, got ${tools.length}`)
  }
  return tools[0]
}

/** Resolves on the next event of this type. */
const nextEvent = <E extends Event>(target: EventTarget, type: string): Promise<E> =>
  new Promise((resolve) => target.addEventListener(type, (event) => resolve(event as E), { once: true }))

const domExceptionNamed = (name: string) => expect.objectContaining({ name })

/**
 * Registers the contract cases. `create` must return a fresh, empty
 * implementation for every case; `cleanup` unregisters anything left behind.
 */
export const describeWebMcpContract = (label: string, create: () => { webMcp: WebMcp; cleanup: () => void }) => {
  describe(`WebMCP contract: ${label}`, () => {
    /** A fresh implementation whose registrations are undone after the case. */
    const withWebMcp = async (run: (webMcp: WebMcp, signal: AbortSignal) => Promise<void>) => {
      const { webMcp, cleanup } = create()
      const controller = new AbortController()
      try {
        await run(webMcp, controller.signal)
      } finally {
        controller.abort()
        cleanup()
      }
    }

    it('reads back a registered tool through getTools()', () =>
      withWebMcp(async ({ toolManager, modelContext }, signal) => {
        await toolManager.registerTool(echoTool('echo', { title: 'Echo', annotations: { readOnlyHint: true } }), {
          signal,
        })

        const tool = await onlyTool(modelContext)

        expect(tool.name).toBe('echo')
        expect(tool.title).toBe('Echo')
        expect(tool.description).toBe('Echoes its input.')
        expect(tool.inputSchema).toEqual({ type: 'object', properties: { text: { type: 'string' } } })
        expect(tool.outputSchema).toEqual({ type: 'object' })
        expect(tool.annotations).toEqual({
          readOnlyHint: true,
          untrustedContentHint: false,
          consequentialHint: false,
          debugging: false,
        })
        expect(tool.origin).toBe(location.origin)
      }))

    it('returns tools sorted by name, not by registration order', () =>
      withWebMcp(async ({ toolManager, modelContext }, signal) => {
        await toolManager.registerTool(echoTool('zeta'), { signal })
        await toolManager.registerTool(echoTool('Alpha'), { signal })
        await toolManager.registerTool(echoTool('alpha'), { signal })

        expect((await modelContext.getTools()).map((tool) => tool.name)).toEqual(['Alpha', 'alpha', 'zeta'])
      }))

    it('describes a tool without natural language properties as empty', () =>
      withWebMcp(async ({ toolManager, modelContext }, signal) => {
        await toolManager.registerTool({ name: 'bare', execute: () => 'ok' }, { signal })

        const tool = await onlyTool(modelContext)

        expect(tool).toMatchObject({ name: 'bare', title: '', description: '', inputSchema: null, annotations: null })
      }))

    it('rejects a duplicate name with InvalidStateError, and frees it on abort', () =>
      withWebMcp(async ({ toolManager, modelContext }, signal) => {
        const first = new AbortController()
        await toolManager.registerTool(echoTool(), { signal: first.signal })

        await expect(toolManager.registerTool(echoTool(), { signal })).rejects.toEqual(
          domExceptionNamed('InvalidStateError'),
        )

        first.abort()
        await toolManager.registerTool(echoTool('echo', { description: 'Second.' }), { signal })
        expect((await modelContext.getTools()).map((tool) => tool.description)).toEqual(['Second.'])
      }))

    it('accepts any 1-128 character name of [a-zA-Z0-9_.-], dots included', () =>
      withWebMcp(async ({ toolManager }, signal) => {
        await toolManager.registerTool(echoTool('orders.list'), { signal })
        await toolManager.registerTool(echoTool('a'.repeat(128)), { signal })
      }))

    it.each(['', 'a'.repeat(129), 'has space', 'ünïcode'])('rejects the name %p with InvalidStateError', (name) =>
      withWebMcp(async ({ toolManager }, signal) => {
        await expect(toolManager.registerTool(echoTool(name), { signal })).rejects.toEqual(
          domExceptionNamed('InvalidStateError'),
        )
      }),
    )

    it('rejects an empty description with InvalidStateError', () =>
      withWebMcp(async ({ toolManager }, signal) => {
        await expect(toolManager.registerTool(echoTool('echo', { description: '' }), { signal })).rejects.toEqual(
          domExceptionNamed('InvalidStateError'),
        )
      }))

    it('rejects a missing execute or schema with TypeError', () =>
      withWebMcp(async ({ toolManager }, signal) => {
        const noExecute = { name: 'echo', naturalLanguageProperties: properties() } as unknown as ToolManagerTool
        const noSchema = echoTool('echo', { inputSchema: undefined as unknown as object })

        await expect(toolManager.registerTool(noExecute, { signal })).rejects.toBeInstanceOf(TypeError)
        await expect(toolManager.registerTool(noSchema, { signal })).rejects.toBeInstanceOf(TypeError)
      }))

    it('rejects a schema that does not serialise to a JSON object', () =>
      withWebMcp(async ({ toolManager }, signal) => {
        const cyclic: Record<string, unknown> = { type: 'object' }
        cyclic.self = cyclic

        await expect(toolManager.registerTool(echoTool('a', { inputSchema: cyclic }), { signal })).rejects.toThrow()
        await expect(
          toolManager.registerTool(echoTool('b', { outputSchema: { toJSON: () => 1 } }), { signal }),
        ).rejects.toBeInstanceOf(TypeError)
      }))

    it('rejects with the abort reason and registers nothing when the signal is already aborted', () =>
      withWebMcp(async ({ toolManager, modelContext }) => {
        const reason = new Error('never mind')

        await expect(toolManager.registerTool(echoTool(), { signal: AbortSignal.abort(reason) })).rejects.toBe(reason)
        expect(await modelContext.getTools()).toEqual([])
      }))

    it('rejects an exposedTo origin that is not potentially trustworthy with SecurityError', () =>
      withWebMcp(async ({ toolManager }, signal) => {
        await expect(
          toolManager.registerTool(echoTool('a'), { signal, exposedTo: ['http://example.com'] }),
        ).rejects.toEqual(domExceptionNamed('SecurityError'))
        await expect(toolManager.registerTool(echoTool('b'), { signal, exposedTo: ['not a url'] })).rejects.toEqual(
          domExceptionNamed('SecurityError'),
        )

        await toolManager.registerTool(echoTool('c'), {
          signal,
          exposedTo: ['https://thunderbolt.example', 'http://localhost:1420'],
        })
      }))

    it('fires toolchange when a tool is registered and when it is unregistered', () =>
      withWebMcp(async ({ toolManager, modelContext }) => {
        const controller = new AbortController()

        const registered = nextEvent(modelContext, 'toolchange')
        await toolManager.registerTool(echoTool(), { signal: controller.signal })
        await registered

        const unregistered = nextEvent(modelContext, 'toolchange')
        controller.abort()
        await unregistered
        expect(await modelContext.getTools()).toEqual([])
      }))

    it('resolves executeTool with the JSON-serialised result', () =>
      withWebMcp(async ({ toolManager, modelContext }, signal) => {
        await toolManager.registerTool(echoTool(), { signal })
        const tool = await onlyTool(modelContext)

        expect(await modelContext.executeTool(tool, { text: 'hi' })).toBe('{"echoed":"hi"}')
      }))

    it('passes the tool a copy of its input, an empty object by default, and an abort signal', () =>
      withWebMcp(async ({ toolManager, modelContext }, signal) => {
        const received: { input: unknown; signal: unknown }[] = []
        await toolManager.registerTool(
          {
            name: 'inspect',
            naturalLanguageProperties: properties(),
            execute: (input: object, options) => {
              received.push({ input, signal: options.signal })
              return 'seen'
            },
          },
          { signal },
        )
        const tool = await onlyTool(modelContext)
        const input = { nested: { value: 1 } }

        await modelContext.executeTool(tool, input)
        await modelContext.executeTool(tool)

        const [withInput, withoutInput] = received
        expect(withInput?.input).toEqual(input)
        expect(withInput?.input).not.toBe(input)
        expect(withInput?.signal).toBeInstanceOf(AbortSignal)
        expect(withoutInput?.input).toEqual({})
      }))

    it('rejects without running the tool when the input fails to serialise, whatever was thrown', () =>
      withWebMcp(async ({ toolManager, modelContext }, signal) => {
        let ran = false
        await toolManager.registerTool(
          {
            name: 'guarded',
            naturalLanguageProperties: properties(),
            execute: () => {
              ran = true
              return 'ran'
            },
          },
          { signal },
        )
        const tool = await onlyTool(modelContext)
        const input = {
          toJSON: () => {
            throw 'null'
          },
        }

        await expect(modelContext.executeTool(tool, input)).rejects.toBe('null')
        expect(ran).toBe(false)
      }))

    it('reports a tool that throws or rejects only as OperationError', () =>
      withWebMcp(async ({ toolManager, modelContext }, signal) => {
        // The draft lets an implementation log the failure; keep it out of the test output.
        const warn = spyOn(console, 'warn').mockImplementation(() => {})
        const failing = (name: string, execute: ToolManagerTool['execute']): ToolManagerTool => ({
          name,
          naturalLanguageProperties: properties(),
          execute,
        })
        await toolManager.registerTool(
          failing('throws', () => {
            throw new Error('secret detail')
          }),
          { signal },
        )
        await toolManager.registerTool(
          failing('rejects', async () => {
            throw new Error('secret detail')
          }),
          { signal },
        )

        for (const tool of await modelContext.getTools()) {
          const failure = modelContext.executeTool(tool)
          await expect(failure).rejects.toEqual(domExceptionNamed('OperationError'))
          await expect(failure).rejects.not.toEqual(expect.objectContaining({ message: 'secret detail' }))
        }
        warn.mockRestore()
      }))

    it('reports a result with no JSON form as OperationError', () =>
      withWebMcp(async ({ toolManager, modelContext }, signal) => {
        await toolManager.registerTool(
          { name: 'nothing', naturalLanguageProperties: properties(), execute: () => undefined },
          { signal },
        )
        await toolManager.registerTool(
          { name: 'bigint', naturalLanguageProperties: properties(), execute: () => ({ big: BigInt(1) }) },
          { signal },
        )

        for (const tool of await modelContext.getTools()) {
          await expect(modelContext.executeTool(tool)).rejects.toEqual(domExceptionNamed('OperationError'))
        }
      }))

    it('refuses a stale Tool with NotFoundError, even after the name is registered again', () =>
      withWebMcp(async ({ toolManager, modelContext }, signal) => {
        const first = new AbortController()
        await toolManager.registerTool(echoTool(), { signal: first.signal })
        const stale = await onlyTool(modelContext)
        first.abort()
        await toolManager.registerTool(echoTool(), { signal })

        await expect(modelContext.executeTool(stale)).rejects.toEqual(domExceptionNamed('NotFoundError'))
      }))

    it('cancels an execution through its signal and fires toolcancel', () =>
      withWebMcp(async ({ toolManager, modelContext }, signal) => {
        let toolSignal: AbortSignal | null = null
        await toolManager.registerTool(
          {
            name: 'slow',
            naturalLanguageProperties: properties(),
            execute: (_input: object, options) => {
              toolSignal = options.signal
              return new Promise(() => {})
            },
          },
          { signal },
        )
        const tool = await onlyTool(modelContext)
        const controller = new AbortController()
        const reason = new Error('stop')

        const activated = nextEvent<ToolEvent>(toolManager, 'toolactivated')
        const execution = modelContext.executeTool(tool, {}, { signal: controller.signal })
        expect((await activated).toolName).toBe('slow')

        const cancelled = nextEvent<ToolEvent>(toolManager, 'toolcancel')
        controller.abort(reason)

        await expect(execution).rejects.toBe(reason)
        expect((await cancelled).toolName).toBe('slow')
        expect(toolSignal!.aborted).toBe(true)
      }))
  })
}
