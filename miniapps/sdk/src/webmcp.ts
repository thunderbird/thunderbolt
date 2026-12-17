/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * WebMCP — the browser's own implementation where there is one, a shim where
 * there isn't.
 *
 * Implements the WebMCP Draft Community Group Report of 14 December 2026
 * (https://github.com/webmachinelearning/webmcp/blob/fe892a91/index.bs, spec
 * commit `fe892a91`, "Introduce `ToolManager`, and move tool registration to
 * it"). The README beside this package pins the same revision; change both
 * together.
 *
 * That draft splits the API in two:
 *
 *   - `window.toolManager.registerTool(tool, options)` — the page registers
 *     tools. This is the API Mini App authors write against.
 *   - `document.modelContext.getTools()` / `executeTool()` — a consumer reads
 *     them back and runs them. The bridge is that consumer.
 *
 * Runtime order:
 *
 *   1. A usable native pair is used as it is, never wrapped or patched.
 *   2. Otherwise the shim is installed into whichever of the two slots is empty.
 *   3. A slot that already holds something is never overwritten, usable or not.
 *      Overwriting would drop every tool registered through it by code that has
 *      never heard of Thunderbolt.
 *   4. Except where the permissions policy denies `tools`, as in a Mini App
 *      frame: native rejects every call there, so the shim takes both slots.
 *
 * The shim follows the draft's algorithms rather than resembling them: a
 * duplicate name rejects with `InvalidStateError`, `executeTool` resolves to the
 * JSON-serialized result, a rejected `execute` surfaces only as
 * `OperationError`, and tools come back from `getTools()` sorted by name. Where
 * it cannot follow the draft, the gap is named below and in the README.
 *
 * Deliberate gaps:
 *   - No permissions policy check. The shim cannot read whether the frame was
 *     granted the `tools` feature, and its only consumer is in the same
 *     document anyway.
 *   - `exposedTo` is validated as the draft requires, then ignored: the bridge
 *     reads tools from the registering document itself, which every tool is
 *     exposed to. Native WebMCP uses it for cross-document discovery.
 *   - `waitForToolsUntil()` is accepted and has no effect. Readiness is only
 *     observable to the user agent's own agent, which the shim does not have;
 *     the bridge coalesces `toolchange` events instead.
 */

/** Hints a tool declares about itself. Self-reported, so never a security decision. */
export type ToolAnnotations = {
  readOnlyHint?: boolean
  untrustedContentHint?: boolean
  consequentialHint?: boolean
  debugging?: boolean
}

/** What an agent reads to decide whether and how to call a tool. */
export type NaturalLanguageProperties = {
  /** Label for user interfaces, such as Thunderbolt's approval prompt. */
  title?: string
  description: string
  /** JSON Schema for the input object. */
  inputSchema: object
  /** JSON Schema for the result. */
  outputSchema: object
  annotations?: ToolAnnotations
}

export type ToolExecuteCallbackOptions = {
  /** Aborted when the caller cancels this execution. */
  signal: AbortSignal
}

/** A tool as registered with `window.toolManager.registerTool()`. */
export type ToolManagerTool = {
  /** 1–128 characters of `[a-zA-Z0-9_.-]`, unique within the document. */
  name: string
  /** Without these the tool is not exposed to agents, Thunderbolt included. */
  naturalLanguageProperties?: NaturalLanguageProperties
  /**
   * Runs the tool. Whatever it returns is serialized with `JSON.stringify`, so
   * return a value that survives that, and describe failures in the result
   * rather than throwing: a caller only ever learns that a throwing tool failed.
   */
  execute: (input: never, options: ToolExecuteCallbackOptions) => unknown
}

export type ToolManagerRegisterToolOptions = {
  /** Origins of other documents that may discover this tool. */
  exposedTo?: string[]
  /** Abort to unregister. */
  signal?: AbortSignal
}

/** `window.toolManager`. */
export type ToolManager = EventTarget & {
  registerTool: (tool: ToolManagerTool, options?: ToolManagerRegisterToolOptions) => Promise<void>
  waitForToolsUntil: (promise: Promise<unknown>) => void
}

/** A registered tool, as `getTools()` describes it. */
export type Tool = {
  readonly name: string
  /** The empty string when the tool declared none. */
  readonly title: string
  /** The empty string when the tool has no natural language properties. */
  readonly description: string
  readonly inputSchema: object | null
  readonly outputSchema: object | null
  readonly source: Window | null
  readonly origin: string
  readonly annotations: Required<ToolAnnotations> | null
}

/** `document.modelContext`. */
export type ModelContext = EventTarget & {
  getTools: (options?: { fromOrigins?: string[] }) => Promise<Tool[]>
  executeTool: (tool: Tool, inputObject?: object, options?: { signal?: AbortSignal }) => Promise<string>
}

/** The two halves, as the bridge uses them. */
export type WebMcp = { toolManager: ToolManager; modelContext: ModelContext; native: boolean }

/** `toolactivated` and `toolcancel`, which name the tool they concern. */
export class ToolEvent extends Event {
  readonly toolName: string

  constructor(type: 'toolactivated' | 'toolcancel', toolName: string) {
    super(type)
    this.toolName = toolName
  }
}

const toolNamePattern = /^[a-zA-Z0-9_.-]{1,128}$/

const invalidState = (message: string) => new DOMException(message, 'InvalidStateError')

/** Orders by UTF-16 code unit, as the draft specifies for `getTools`; `localeCompare` would not. */
const compareByCodeUnit = (a: { name: string }, b: { name: string }): number => {
  if (a.name === b.name) {
    return 0
  }
  return a.name < b.name ? -1 : 1
}

/** `JSON.stringify` that reports a value with no JSON form (a `BigInt`, a cycle, `undefined`) as `undefined`. */
const tryStringify = (value: unknown): string | undefined => {
  try {
    return JSON.stringify(value)
  } catch {
    return undefined
  }
}

/**
 * The draft's "serialize a JavaScript object to a JSON object string".
 *
 * Throws a `TypeError` when the value has no JSON form or serializes to
 * something other than an object or array, such as a `toJSON()` returning `1`,
 * and rethrows what `JSON.stringify` throws on a cycle or a `BigInt`.
 */
const serializeJsonObject = (value: object): string => {
  const result: unknown = JSON.stringify(value)
  if (typeof result !== 'string') {
    throw new TypeError('The value has no JSON form.')
  }
  const parsed: unknown = JSON.parse(result)
  if (typeof parsed !== 'object' || parsed === null) {
    throw new TypeError('The value must serialize to a JSON object.')
  }
  return result
}

/** A `required object` dictionary member, converted as WebIDL would. */
const requireObject = (value: unknown, member: string): object => {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    throw new TypeError(`${member} must be an object.`)
  }
  return value
}

const loopbackHost = /^(localhost|.+\.localhost|127(\.\d{1,3}){3}|\[::1\])$/

/** The URL standard's "potentially trustworthy" test, for the origins the draft accepts. */
const isPotentiallyTrustworthy = (url: URL): boolean =>
  url.protocol === 'https:' || url.protocol === 'wss:' || url.protocol === 'file:' || loopbackHost.test(url.hostname)

const parseUrl = (value: string): URL | null => {
  try {
    return new URL(value)
  } catch {
    return null
  }
}

/**
 * The `exposedTo` list naming the Thunderbolt host, or an empty list when the
 * draft would refuse that origin.
 *
 * `registerTool` rejects the whole registration with `SecurityError` when any
 * `exposedTo` origin isn't potentially trustworthy, natively and in the shim.
 * A self-hosted Thunderbolt on plain http (`http://thunderbolt.lan`) is such an
 * origin, and naming it would lose every tool. Leaving it out loses nothing:
 * the bridge reads tools from the app's own document, which sees all of its
 * own tools whatever `exposedTo` says.
 *
 * The same goes for a host with an opaque origin, such as the desktop app's
 * `tauri://localhost`: its origin serializes as `"null"`, which no other
 * document can match and which `registerTool` refuses.
 */
export const exposedToHost = (hostOrigin: string): string[] => {
  const url = parseUrl(hostOrigin)
  return url && url.origin !== 'null' && isPotentiallyTrustworthy(url) ? [url.origin] : []
}

/** Parses an origin list as the draft does, rejecting with `SecurityError`. */
const parseOrigins = (origins: readonly string[] | undefined): string[] =>
  (origins ?? []).map((origin) => {
    const url = parseUrl(String(origin))
    if (!url || !isPotentiallyTrustworthy(url)) {
      throw new DOMException(`"${origin}" is not a potentially trustworthy origin.`, 'SecurityError')
    }
    return url.origin
  })

/** A natural language properties dictionary, validated and with its schemas serialized. */
type StoredProperties = {
  title: string | null
  description: string
  inputSchema: string
  outputSchema: string
  annotations: Required<ToolAnnotations> | null
}

type ToolDefinition = {
  name: string
  properties: StoredProperties | null
  execute: ToolManagerTool['execute']
}

/**
 * Validates natural language properties, in the draft's order.
 *
 * Throws what `registerTool` must reject with.
 */
const storeProperties = (properties: NaturalLanguageProperties | undefined): StoredProperties | null => {
  if (properties === undefined) {
    return null
  }
  requireObject(properties, 'naturalLanguageProperties')
  if (properties.description === undefined) {
    throw new TypeError('naturalLanguageProperties.description is required.')
  }
  const description = String(properties.description)
  const inputSchema = requireObject(properties.inputSchema, 'naturalLanguageProperties.inputSchema')
  const outputSchema = requireObject(properties.outputSchema, 'naturalLanguageProperties.outputSchema')
  if (description === '') {
    throw invalidState('A tool description must not be empty.')
  }
  const annotations = properties.annotations
  return {
    title: properties.title === undefined ? null : String(properties.title),
    description,
    inputSchema: serializeJsonObject(inputSchema),
    outputSchema: serializeJsonObject(outputSchema),
    annotations:
      annotations === undefined
        ? null
        : {
            readOnlyHint: Boolean(annotations.readOnlyHint),
            untrustedContentHint: Boolean(annotations.untrustedContentHint),
            consequentialHint: Boolean(annotations.consequentialHint),
            debugging: Boolean(annotations.debugging),
          },
  }
}

/**
 * Marks a shim, and points from either half to the pair it belongs to.
 *
 * Needed because a shim that satisfies the interface is indistinguishable from
 * native by duck-typing, so without it a second copy of this SDK on the page
 * would adopt the first one's registry believing it to be the browser's.
 * `Symbol.for`, not `Symbol()`, so two bundled copies of this module agree.
 */
const shimBrand = Symbol.for('thunderbolt.miniapp.webmcpShim')

type Branded = { [shimBrand]?: WebMcp }

const pairOf = (candidate: unknown): WebMcp | null =>
  candidate && typeof candidate === 'object' ? ((candidate as Branded)[shimBrand] ?? null) : null

/**
 * A WebMCP registry with no browser behind it.
 *
 * Exported for the tests and for an app that wants a private registry;
 * ordinary use goes through {@link installWebMcp}.
 */
export const createWebMcpShim = (): WebMcp => {
  /* Keyed by a per-registration id, not by name, as the draft's tool map is: a
   * `Tool` handed out for one registration must not run a later tool that
   * happens to reuse its name. */
  const toolMap = new Map<symbol, ToolDefinition>()
  const toolIds = new WeakMap<Tool, symbol>()
  const pendingExecutions = new Map<symbol, AbortController>()

  const toolManager = new EventTarget() as ToolManager
  const modelContext = new EventTarget() as ModelContext

  /* The draft fires `toolchange` from a queued task, so a listener never runs
   * inside the `registerTool` call or the abort that caused it. */
  const queueToolChange = (afterDispatch?: () => void) =>
    setTimeout(() => {
      modelContext.dispatchEvent(new Event('toolchange'))
      afterDispatch?.()
    }, 0)

  const hasName = (name: string) => [...toolMap.values()].some((definition) => definition.name === name)

  toolManager.registerTool = async (tool, options = {}) => {
    requireObject(tool, 'tool')
    if (tool.name === undefined) {
      throw new TypeError('A tool needs a name.')
    }
    if (typeof tool.execute !== 'function') {
      throw new TypeError(`Tool "${String(tool.name)}" needs an execute function.`)
    }
    const name = String(tool.name)
    if (hasName(name)) {
      throw invalidState(`A tool named "${name}" is already registered.`)
    }
    if (!toolNamePattern.test(name)) {
      throw invalidState(`Tool name "${name}" must be 1-128 characters of [a-zA-Z0-9_.-].`)
    }
    const properties = storeProperties(tool.naturalLanguageProperties)
    // Again: serializing a schema can run a `toJSON()` that registers the same name.
    if (hasName(name)) {
      throw invalidState(`A tool named "${name}" is already registered.`)
    }
    const { signal } = options
    if (signal?.aborted) {
      throw signal.reason
    }
    parseOrigins(options.exposedTo)

    const toolId = Symbol(name)
    toolMap.set(toolId, { name, properties, execute: tool.execute })

    return new Promise<void>((resolve, reject) => {
      signal?.addEventListener(
        'abort',
        () => {
          // Unregistering never cancels an execution already running.
          toolMap.delete(toolId)
          queueToolChange()
          reject(signal.reason)
        },
        { once: true },
      )
      queueToolChange(resolve)
    })
  }

  toolManager.waitForToolsUntil = (promise) => {
    // Observed so a rejection it settles with is not reported as unhandled on our account.
    Promise.resolve(promise).catch(() => {})
  }

  modelContext.getTools = async (options = {}) => {
    parseOrigins(options.fromOrigins)
    const tools = [...toolMap].map(([toolId, { name, properties }]) => {
      const tool: Tool = Object.freeze({
        name,
        title: properties?.title ?? '',
        description: properties?.description ?? '',
        inputSchema: properties ? (JSON.parse(properties.inputSchema) as object) : null,
        outputSchema: properties ? (JSON.parse(properties.outputSchema) as object) : null,
        source: typeof window === 'undefined' ? null : window,
        origin: typeof location === 'undefined' ? 'null' : location.origin,
        annotations: properties?.annotations ? { ...properties.annotations } : null,
      })
      toolIds.set(tool, toolId)
      return tool
    })
    // Code unit order, as the draft specifies; `localeCompare` would not be.
    return tools.sort(compareByCodeUnit)
  }

  /**
   * Runs one tool and settles with its JSON text, or with whichever comes first
   * of completion and the caller's `signal`.
   *
   * Promise callbacks rather than `await` because cancelling must reject
   * immediately while the tool, which cannot be interrupted, keeps running.
   */
  const runExecution = (definition: ToolDefinition, input: string, signal: AbortSignal | undefined) =>
    new Promise<string>((resolve, reject) => {
      const executionId = Symbol(definition.name)
      const controller = new AbortController()
      pendingExecutions.set(executionId, controller)

      /**
       * True once, for whichever of completion or cancellation gets there first.
       * Also detaches from the caller's signal, which may be long-lived and
       * reused across calls.
       */
      const finish = () => {
        signal?.removeEventListener('abort', onAbort)
        return pendingExecutions.delete(executionId)
      }

      const onAbort = () => {
        reject(signal?.reason)
        if (finish()) {
          controller.abort()
          toolManager.dispatchEvent(new ToolEvent('toolcancel', definition.name))
        }
      }

      signal?.addEventListener('abort', onAbort, { once: true })

      // `async` turns a synchronous throw into a rejection, as WebIDL converts it.
      const execute = async () => definition.execute(JSON.parse(input) as never, { signal: controller.signal })

      void execute().then(
        (value: unknown) => {
          if (!finish()) {
            return
          }
          const serialized = tryStringify(value)
          if (serialized === undefined) {
            reject(new DOMException(`Tool "${definition.name}" returned a value with no JSON form.`, 'OperationError'))
            return
          }
          resolve(serialized)
        },
        (reason: unknown) => {
          console.warn(`[thunderbolt] Tool "${definition.name}" failed:`, reason)
          if (finish()) {
            reject(new DOMException(`Tool "${definition.name}" failed.`, 'OperationError'))
          }
        },
      )

      toolManager.dispatchEvent(new ToolEvent('toolactivated', definition.name))
    })

  // `async`, so each validation failure below is a rejected promise rather than a throw.
  modelContext.executeTool = async (tool, inputObject = {}, options = {}) => {
    const toolId = toolIds.get(tool)
    if (!toolId) {
      throw new TypeError('executeTool needs a Tool returned by getTools().')
    }
    // Serialized before anything runs: a failed `toJSON()` must never reach the tool.
    const input = serializeJsonObject(requireObject(inputObject, 'inputObject'))
    const { signal } = options
    signal?.throwIfAborted()
    const definition = toolMap.get(toolId)
    if (!definition) {
      throw new DOMException(`Tool "${tool.name}" is no longer registered.`, 'NotFoundError')
    }
    return runExecution(definition, input, signal)
  }

  const pair: WebMcp = { toolManager, modelContext, native: false }
  ;(toolManager as Branded)[shimBrand] = pair
  ;(modelContext as Branded)[shimBrand] = pair
  return pair
}

type WebMcpWindow = Window & { toolManager?: unknown }
type WebMcpDocument = Document & { modelContext?: unknown }

const isUsableToolManager = (candidate: unknown): candidate is ToolManager =>
  candidate instanceof EventTarget &&
  !pairOf(candidate) &&
  typeof (candidate as ToolManager).registerTool === 'function'

const isUsableModelContext = (candidate: unknown): candidate is ModelContext =>
  candidate instanceof EventTarget &&
  !pairOf(candidate) &&
  typeof (candidate as ModelContext).getTools === 'function' &&
  typeof (candidate as ModelContext).executeTool === 'function'

/**
 * Native WebMCP, if this browser has a usable implementation of this draft.
 *
 * Both halves or neither. A `document.modelContext` from an earlier draft,
 * which had `registerTool` on it and no `window.toolManager`, cannot read back
 * what a page registers through `window.toolManager`, so it does not count.
 */
export const nativeWebMcp = (): WebMcp | null => {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return null
  }
  const toolManager = (window as WebMcpWindow).toolManager
  const modelContext = (document as WebMcpDocument).modelContext
  if (!isUsableToolManager(toolManager) || !isUsableModelContext(modelContext)) {
    return null
  }
  return { toolManager, modelContext, native: true }
}

type FeaturePolicy = { allowsFeature: (feature: string) => boolean }
type PolicyDocument = Document & { permissionsPolicy?: FeaturePolicy; featurePolicy?: FeaturePolicy }

/**
 * True when this document's permissions policy denies the `tools` feature.
 *
 * The draft gates every WebMCP method on that feature, so native WebMCP in
 * such a document rejects `registerTool`, `getTools` and `executeTool` alike
 * with `NotAllowedError`. Thunderbolt embeds Mini Apps with an empty `allow`,
 * which denies it on purpose: the host reads tools over the bridge, not through
 * the browser. Chrome answers through `document.permissionsPolicy` or the older
 * `document.featurePolicy`; a browser with neither is taken to allow it.
 */
const isToolsFeatureDenied = (): boolean => {
  const policy = (document as PolicyDocument).permissionsPolicy ?? (document as PolicyDocument).featurePolicy
  return policy?.allowsFeature('tools') === false
}

const findDescriptor = (target: object | null, key: string): PropertyDescriptor | undefined =>
  target === null
    ? undefined
    : (Object.getOwnPropertyDescriptor(target, key) ?? findDescriptor(Object.getPrototypeOf(target), key))

/**
 * True when `target[key]` is an attribute the browser itself defines: an
 * accessor, own or inherited, whose getter is native code.
 *
 * Only such a slot is blocked by a permissions policy that denies `tools`. A
 * script polyfill keeps a plain JavaScript registry there, which the policy
 * does not touch, so it keeps working and must not be displaced.
 */
const isBrowserAttribute = (target: object, key: string): boolean => {
  const getter = findDescriptor(target, key)?.get
  return typeof getter === 'function' && /\{\s*\[native code\]\s*\}\s*$/.test(Function.prototype.toString.call(getter))
}

let installed: WebMcp | null = null

/**
 * Puts a shim half into its slot, when the slot is empty or when `displace` is
 * set because what holds it cannot be used in this document.
 *
 * `defineProperty` because a native attribute that came back empty can still be
 * an accessor, and plain assignment to a getter-only property fails silently.
 * Displacing defines an own property that shadows the native accessor on the
 * prototype; the native object itself is untouched.
 */
const fillSlot = (target: object, key: string, value: unknown, displace = false): boolean => {
  if (!displace && (target as Record<string, unknown>)[key] !== undefined) {
    return false
  }
  Object.defineProperty(target, key, { value, configurable: true, writable: false, enumerable: true })
  return true
}

/**
 * `window.toolManager` and `document.modelContext`, installing the shim where
 * the browser has no usable implementation.
 *
 * Idempotent, and never destructive: native is only read, and a slot holding
 * something the shim cannot use is left alone with a warning, because that is
 * the only way an author finds out their registrations are going somewhere
 * Thunderbolt does not read.
 *
 * The exception is a document whose permissions policy denies `tools`, such as
 * a Mini App frame in Thunderbolt. Native WebMCP there refuses every call, so
 * it is not usable and the shim takes each slot the browser itself defines,
 * shadowing the native attribute. Without that, a browser shipping WebMCP would
 * lose every tool of every Mini App. A script polyfill in a slot is not blocked
 * by the policy, so it is kept like any other occupant.
 *
 * On the server, where a Next.js Mini App imports this during SSR, it returns
 * a detached shim and installs nothing: there is no document to install onto,
 * and one request's registrations must not be served to the next.
 */
export const installWebMcp = (): WebMcp => {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return createWebMcpShim()
  }
  const blocked = blockedBrowserSlots()
  const native = nativeWebMcp()
  if (native && !blocked.toolManager && !blocked.modelContext) {
    return native
  }
  const adopted = pairOf((window as WebMcpWindow).toolManager) ?? pairOf((document as WebMcpDocument).modelContext)
  if (adopted) {
    // Another copy of this module got here first. Sharing its registry keeps the
    // app's registrations and the bridge's reads in the same map.
    installed ??= adopted
    return installed
  }
  installed ??= installShim(blocked)
  return installed
}

/** Which of the browser's own slots a policy denying `tools` makes unusable here. */
const blockedBrowserSlots = (): { toolManager: boolean; modelContext: boolean } => {
  const denied = isToolsFeatureDenied()
  return {
    toolManager: denied && isBrowserAttribute(window, 'toolManager'),
    modelContext: denied && isBrowserAttribute(document, 'modelContext'),
  }
}

/** Installs a fresh shim, and warns about each slot that held something it could not displace. */
const installShim = (blocked: { toolManager: boolean; modelContext: boolean }): WebMcp => {
  const shim = createWebMcpShim()
  const occupied: string[] = []
  if (!fillSlot(window, 'toolManager', shim.toolManager, blocked.toolManager)) {
    occupied.push('window.toolManager')
  }
  if (!fillSlot(document, 'modelContext', shim.modelContext, blocked.modelContext)) {
    occupied.push('document.modelContext')
  }
  if (occupied.length > 0) {
    console.warn(
      `[thunderbolt] ${occupied.join(' and ')} already held something this SDK cannot read tools back from, ` +
        'so it was left alone. Tools registered through it will not reach Thunderbolt.',
    )
  }
  return shim
}

/**
 * Test seam. Removes the shim so the next install detects from scratch.
 *
 * `keepGlobals` forgets only the module memo, which is what a second copy of
 * this module sees: its own memo empty while the page already carries a shim.
 */
export const resetWebMcpForTests = (options?: { keepGlobals?: boolean }): void => {
  installed = null
  if (options?.keepGlobals || typeof window === 'undefined') {
    return
  }
  if (pairOf((window as WebMcpWindow).toolManager)) {
    delete (window as WebMcpWindow).toolManager
  }
  if (pairOf((document as WebMcpDocument).modelContext)) {
    delete (document as WebMcpDocument).modelContext
  }
}

/*
 * Installed on import, like any polyfill. An app that registers at module
 * scope, or before the bridge connects, would otherwise find
 * `window.toolManager` undefined; the native API has no ordering rule, so the
 * shim cannot have one either.
 */
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  installWebMcp()
}
