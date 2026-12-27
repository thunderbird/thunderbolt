/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Builds a Pi-compatible Anthropic model whose HTTP goes through an injected
 * `fetch`. This is the seam the in-browser embed needs: the app must route LLM
 * calls through its CORS proxy via a custom fetch, but Pi's built-in anthropic
 * provider constructs its `@anthropic-ai/sdk` client without a `fetch` hook.
 *
 * The `@anthropic-ai/sdk` constructor *does* accept `fetch`, and Pi's
 * `anthropic-messages` API exposes a public `client?: Anthropic` option that
 * skips internal client construction. So we build the SDK client ourselves with
 * the injected fetch and hand it to Pi via that option — no fork of Pi.
 *
 * The one wrinkle: the harness drives streaming through `Models.streamSimple`,
 * and Pi's `streamSimple` rebuilds its options via `buildBaseOptions`, which
 * drops the `client` field. Only the full `stream` entry point honors `client`.
 * So this module re-implements Pi's thin simple→full options bridge (reusing
 * Pi's own exported `buildBaseOptions`/`adjustMaxTokensForThinking`) and injects
 * the pre-built client into the full `stream` call.
 *
 * Header fidelity note: handing Pi a pre-built client bypasses its per-request
 * header logic. We restore the two static headers that matter for the browser
 * (`accept`, `anthropic-dangerous-direct-browser-access`). The only per-request
 * header lost for tool-using runs is the `fine-grained-tool-streaming` beta
 * (incremental tool-arg streaming — UX only, not correctness). The interleaved-
 * thinking beta is irrelevant here: every adaptive model (e.g. claude-opus-4-8)
 * has it built in and Pi skips that header for them anyway.
 */

import Anthropic from '@anthropic-ai/sdk'
import {
  type Api,
  type AnthropicEffort,
  type AnthropicOptions,
  type Context,
  type Model,
  type Models,
  type ProviderStreams,
  type SimpleStreamOptions,
  type ThinkingLevel,
  createModels,
  createProvider,
  hasApi,
} from '@earendil-works/pi-ai'
import { stream as anthropicStream } from '@earendil-works/pi-ai/api/anthropic-messages'
import { adjustMaxTokensForThinking, buildBaseOptions } from '@earendil-works/pi-ai/api/simple-options'
import { builtinModels } from '@earendil-works/pi-ai/providers/all'
import { boundApiKeyAuth } from './bound-api-key-auth.ts'
import { withThinkingLevelOverrides } from './thinking-level-map.ts'
import { defaultContextWindow, defaultMaxTokens } from './openai-compat-model.ts'

/** Default provider id of the resolved model; matches Pi's built-in anthropic provider. */
const provider = 'anthropic'
const apiId = 'anthropic-messages'

/** Valid adaptive-thinking effort levels, used to narrow catalog overrides. */
const efforts: readonly AnthropicEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']

/**
 * Minimal fetch shape every request is routed through. The app passes its proxy
 * fetch (`FetchFn` from `src/lib/proxy-fetch.ts`, which additionally carries a
 * `preconnect` method); a bare global fetch also satisfies this. Declared
 * structurally — rather than as `typeof globalThis.fetch` — to dodge the
 * Bun-vs-DOM `preconnect` signature clash that `typeof fetch` triggers when both
 * type roots are loaded (the same reason `proxy-fetch.ts` pins its own `FetchFn`
 * alias). Assignable to `@anthropic-ai/sdk`'s `Fetch` option, and every proxy
 * fetch is assignable to it.
 */
export type AgentFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/** Inputs for {@link buildAnthropicModel}. */
export type BuildAnthropicModelOptions = {
  /** Anthropic API key (used to build the SDK client; HTTP still flows through `fetch`). */
  readonly apiKey: string
  /** Optional Messages API base URL for a managed Anthropic proxy. */
  readonly baseURL?: string
  /** Optional Pi catalog id when `modelId` is a managed public alias. */
  readonly catalogModelId?: string
  /** Provider id to register the model under. Defaults to `anthropic`. */
  readonly providerId?: string
  readonly contextWindow?: number
  /** The fetch implementation every request is routed through (e.g. the app's proxy fetch). */
  readonly fetch: AgentFetch
  /** Anthropic model id sent on the wire, e.g. `claude-opus-4-8` or `opus-5`. */
  readonly modelId: string
  /** Levels that differ from the borrowed catalog entry, e.g. `{ off: null }` where thinking cannot be disabled. */
  readonly thinkingLevelMap?: Model<typeof apiId>['thinkingLevelMap']
  /**
   * Build the model from these facts instead of Pi's catalog, for a model the catalog can't know
   * (an admin's model whose upstream id Pi does not list). It reasons not, and costs nothing here.
   */
  readonly synthetic?: { readonly supportsImages: boolean }
}

/** An anthropic-messages model outside Pi's catalog, built from what the caller knows of it. */
const synthesizeAnthropicModel = (
  opts: BuildAnthropicModelOptions & { synthetic: { supportsImages: boolean } },
): Model<typeof apiId> => ({
  id: opts.modelId,
  name: opts.modelId,
  api: apiId,
  provider: opts.providerId ?? provider,
  baseUrl: opts.baseURL ?? 'https://api.anthropic.com',
  reasoning: false,
  input: opts.synthetic.supportsImages ? ['text', 'image'] : ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: opts.contextWindow ?? defaultContextWindow,
  maxTokens: defaultMaxTokens,
})

/** The catalog model for `opts`, with the caller's wire id, base URL and context window. */
const resolveCatalogModel = (opts: BuildAnthropicModelOptions): Model<typeof apiId> => {
  const catalogModelId = opts.catalogModelId ?? opts.modelId
  const catalogModel = builtinModels().getModel(provider, catalogModelId)
  if (!catalogModel || !hasApi(catalogModel, apiId)) {
    throw new Error(`Unknown Anthropic model "${catalogModelId}".`)
  }
  return withThinkingLevelOverrides(
    {
      ...catalogModel,
      id: opts.modelId,
      provider: opts.providerId ?? provider,
      baseUrl: opts.baseURL ?? catalogModel.baseUrl,
      contextWindow: opts.contextWindow ?? catalogModel.contextWindow,
      compat: opts.catalogModelId ? { ...catalogModel.compat, supportsToolReferences: true } : catalogModel.compat,
    },
    opts.thinkingLevelMap,
  )
}

/**
 * Whether Pi's built-in Anthropic catalog can resolve `modelId` as an
 * anthropic-messages model. The adapter's routing gate calls this so a model id
 * Pi doesn't know (e.g. a brand-new claude the catalog lacks) falls back to the
 * legacy pipeline instead of crashing the chat. Cheap — the catalog is in-memory.
 *
 * @param modelId - the Anthropic model id to probe, e.g. `claude-opus-4-8`
 * @returns true if the catalog has an anthropic-messages model with that id
 */
export const isKnownAnthropicModel = (modelId: string): boolean => {
  const resolved = builtinModels().getModel(provider, modelId)
  return Boolean(resolved && hasApi(resolved, apiId))
}

/**
 * Narrows a dispatched `Model<Api>` to the anthropic-messages model this
 * provider exclusively serves, surfacing misuse loudly rather than guessing.
 */
const requireAnthropic = (model: Model<Api>): Model<typeof apiId> => {
  if (!hasApi(model, apiId)) {
    throw new Error(`Expected an "${apiId}" model, got "${model.api}".`)
  }
  return model
}

/**
 * Maps a Pi thinking level to an Anthropic adaptive-thinking effort, honoring a
 * model's `thinkingLevelMap` override (e.g. opus models remap `xhigh`). Mirrors
 * Pi's internal mapping, which is not exported.
 */
const mapThinkingLevelToEffort = (model: Model<typeof apiId>, level: ThinkingLevel): AnthropicEffort => {
  const mapped = model.thinkingLevelMap?.[level]
  // `efforts.find` validates the catalog override as a real effort (type-safe,
  // no cast). Every Anthropic catalog override is valid, so this matches Pi.
  const override = typeof mapped === 'string' ? efforts.find((effort) => effort === mapped) : undefined
  if (override) {
    return override
  }
  if (level === 'minimal' || level === 'low') {
    return 'low'
  }
  if (level === 'medium') {
    return 'medium'
  }
  return 'high'
}

/**
 * Re-implements Pi's `streamSimple` simple→full bridge so the `client` survives
 * into the full `stream` call. Reuses Pi's exported helpers for the parts that
 * are exported; only the (unexported) effort mapping is reproduced above.
 */
const toFullAnthropicOptions = (
  model: Model<typeof apiId>,
  context: Context,
  options?: SimpleStreamOptions,
): AnthropicOptions => {
  const base = buildBaseOptions(model, context, options, options?.apiKey)
  if (!options?.reasoning) {
    return { ...base, thinkingEnabled: false }
  }
  if (model.compat?.forceAdaptiveThinking === true) {
    return { ...base, thinkingEnabled: true, effort: mapThinkingLevelToEffort(model, options.reasoning) }
  }
  const adjusted = adjustMaxTokensForThinking(
    base.maxTokens,
    model.maxTokens,
    options.reasoning,
    options.thinkingBudgets,
  )
  return {
    ...base,
    maxTokens: adjusted.maxTokens,
    thinkingEnabled: true,
    thinkingBudgetTokens: adjusted.thinkingBudget,
  }
}

/**
 * Builds the `@anthropic-ai/sdk` client with the injected fetch, restoring the
 * static headers Pi would otherwise add for direct browser access.
 */
const createAnthropicClient = (model: Model<typeof apiId>, opts: BuildAnthropicModelOptions): Anthropic =>
  new Anthropic({
    apiKey: opts.apiKey,
    baseURL: model.baseUrl,
    fetch: opts.fetch,
    dangerouslyAllowBrowser: true,
    defaultHeaders: {
      accept: 'application/json',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
  })

/**
 * Resolves an Anthropic model and wires it through a provider whose HTTP flows
 * through `opts.fetch`. Drop-in replacement for `resolveModel`: returns the same
 * `{ models, model }` shape the harness consumes.
 *
 * @param opts - api key, injected fetch, and the model id to resolve
 * @returns the wired provider collection and the resolved model
 * @throws if `opts.modelId` is not in Pi's built-in Anthropic catalog and `opts.synthetic` is unset
 */
export const buildAnthropicModel = (
  opts: BuildAnthropicModelOptions,
): { models: Models; model: Model<typeof apiId> } => {
  const resolved = opts.synthetic
    ? synthesizeAnthropicModel({ ...opts, synthetic: opts.synthetic })
    : resolveCatalogModel(opts)

  const client = createAnthropicClient(resolved, opts)
  const api: ProviderStreams = {
    stream: (model, context, options) => anthropicStream(requireAnthropic(model), context, { ...options, client }),
    streamSimple: (model, context, options) => {
      const narrowed = requireAnthropic(model)
      return anthropicStream(narrowed, context, { ...toFullAnthropicOptions(narrowed, context, options), client })
    },
  }

  const models = createModels()
  models.setProvider(
    createProvider({
      id: resolved.provider,
      name: 'Anthropic',
      baseUrl: resolved.baseUrl,
      // Advisory only: the pre-built `client` owns the real credential
      // (`opts.apiKey`, bound for the session). This descriptor lets Pi's
      // status/credential-store reporting recognize the provider; the resolved
      // key never reaches the wire because the injected client is used as-is.
      auth: { apiKey: boundApiKeyAuth('Anthropic API key', opts.apiKey) },
      models: [resolved],
      api,
    }),
  )

  return { models, model: resolved }
}
