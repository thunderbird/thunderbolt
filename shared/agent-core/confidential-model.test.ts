/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import type { AssistantMessageEvent, Context } from '@earendil-works/pi-ai'
import { defaultModelKimiK31Pro, defaultModels } from '../defaults/models.ts'
import { buildConfidentialModel, type BuildConfidentialModelOptions } from './index.ts'

const context: Context = { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] }

const sseResponse = (model: string): Response =>
  new Response(
    [
      `data: ${JSON.stringify({
        id: 'completion',
        object: 'chat.completion.chunk',
        created: 1,
        model,
        choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: null }],
      })}`,
      `data: ${JSON.stringify({
        id: 'completion',
        object: 'chat.completion.chunk',
        created: 1,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
      })}`,
      'data: [DONE]',
      '',
    ].join('\n\n'),
    { headers: { 'content-type': 'text/event-stream' } },
  )

const build = (overrides: Partial<BuildConfidentialModelOptions> = {}): ReturnType<typeof buildConfidentialModel> =>
  buildConfidentialModel({
    providerId: 'thunderbolt',
    modelId: 'glm-5-2',
    vendor: 'zhipu',
    baseURL: 'https://cloud.example/v1/tinfoil',
    apiKey: 'placeholder',
    fetch: async () => sseResponse('glm-5-2'),
    reasoning: true,
    contextWindow: 131_072,
    supportsImages: false,
    ...overrides,
  })

const providerFor = (built: ReturnType<typeof buildConfidentialModel>) => {
  const provider = built.models.getProvider('thunderbolt')
  if (!provider) {
    throw new Error('expected confidential provider')
  }
  return provider
}

const collectEvents = async (built: ReturnType<typeof buildConfidentialModel>): Promise<AssistantMessageEvent[]> => {
  const events: AssistantMessageEvent[] = []
  for await (const event of providerFor(built).streamSimple(built.model, context, { reasoning: 'high' })) {
    events.push(event)
  }
  return events
}

describe('buildConfidentialModel compatibility', () => {
  it.each([
    ['zhipu GLM', 'glm-5-2', 'zhipu', { type: 'enabled', clear_thinking: false }, 'high'],
    ['GLM 5.3', 'glm-5-3', 'zhipu', { type: 'enabled', clear_thinking: false }, 'max'],
    ['legacy GLM 5.3 Flash', 'glm-5-3-flash', 'zhipu', { type: 'enabled', clear_thinking: false }, 'low'],
    ['DeepSeek V4 Flash', 'deepseek-v4-flash', 'deepseek', { type: 'enabled' }, 'high'],
  ] as const)(
    'uses catalog-driven Pi thinking metadata for %s',
    async (_name, modelId, vendor, thinking, reasoning) => {
      const payloads: Array<{ readonly thinking?: unknown; readonly reasoning_effort?: unknown }> = []
      const built = build({
        modelId,
        vendor,
        fetch: async (_input, init) => {
          payloads.push((await new Response(init?.body).json()) as (typeof payloads)[number])
          return sseResponse(modelId)
        },
      })

      await providerFor(built).streamSimple(built.model, context, { reasoning }).result()

      expect(payloads).toHaveLength(1)
      expect(payloads[0]).toMatchObject({ model: modelId, thinking, reasoning_effort: reasoning })
    },
  )

  // Tinfoil's `reasoning_params` for DeepSeek V4.1 Flash: effort_map low→low,
  // medium→high, high→xhigh under `chat_template_kwargs`, `{ thinking: false }` off.
  it.each([
    ['off', undefined, { thinking: false }],
    ['minimal', 'minimal', { thinking: true, reasoning_effort: 'low' }],
    ['low', 'low', { thinking: true, reasoning_effort: 'low' }],
    ['medium', 'medium', { thinking: true, reasoning_effort: 'high' }],
    ['high', 'high', { thinking: true, reasoning_effort: 'xhigh' }],
    ['xhigh', 'xhigh', { thinking: true, reasoning_effort: 'xhigh' }],
    ['max', 'max', { thinking: true, reasoning_effort: 'xhigh' }],
  ] as const)(
    'sends DeepSeek V4.1 Flash reasoning %s as Tinfoil chat_template_kwargs',
    async (_name, reasoning, kwargs) => {
      const payloads: unknown[] = []
      const built = build({
        modelId: 'deepseek-v4-1-flash',
        vendor: 'deepseek',
        fetch: async (_input, init) => {
          payloads.push(await new Response(init?.body).json())
          return sseResponse('deepseek-v4-1-flash')
        },
      })

      await providerFor(built).streamSimple(built.model, context, { reasoning }).result()

      expect(payloads).toHaveLength(1)
      expect(payloads[0]).toMatchObject({ model: 'deepseek-v4-1-flash', chat_template_kwargs: kwargs })
      expect(payloads[0]).not.toHaveProperty('thinking')
      expect(payloads[0]).not.toHaveProperty('reasoning_effort')
    },
  )

  // Tinfoil's supported_efforts for Kimi K3.1 Pro are low, high and max; every
  // Pi level lands on one of them as a top-level reasoning_effort, and an
  // omitted level leaves the provider default.
  it.each([
    ['omitted', undefined, undefined],
    ['minimal', 'minimal', 'low'],
    ['low', 'low', 'low'],
    ['medium', 'medium', 'high'],
    ['high', 'high', 'high'],
    ['xhigh', 'xhigh', 'max'],
    ['max', 'max', 'max'],
  ] as const)('sends Kimi K3.1 Pro reasoning %s as Tinfoil effort %s', async (_name, reasoning, effort) => {
    const payloads: Array<Record<string, unknown>> = []
    const built = build({
      modelId: defaultModelKimiK31Pro.model,
      vendor: defaultModelKimiK31Pro.vendor,
      fetch: async (_input, init) => {
        payloads.push(await new Response(init?.body).json())
        return sseResponse(defaultModelKimiK31Pro.model)
      },
    })

    await providerFor(built).streamSimple(built.model, context, { reasoning }).result()

    expect(payloads).toHaveLength(1)
    expect(payloads[0]).toMatchObject({ model: defaultModelKimiK31Pro.model })
    expect(payloads[0].reasoning_effort).toBe(effort)
    expect(payloads[0]).not.toHaveProperty('thinking')
    expect(payloads[0]).not.toHaveProperty('chat_template_kwargs')
  })

  it.each(
    defaultModels.filter(({ isConfidential }) => isConfidential === 1).map((model) => [model.name, model] as const),
  )('resolves Pi compatibility for the shipped confidential model %s', (_name, model) => {
    expect(() => build({ modelId: model.model, vendor: model.vendor })).not.toThrow()
  })

  it('fails at build time for a vendor Pi does not know', () => {
    expect(() => build({ modelId: 'secret-model', vendor: 'unknown' })).toThrow(
      'Managed model "secret-model" has no Pi compatibility metadata.',
    )
  })

  it('runs a model with no vendor as a generic chat model through the sealed fetch', async () => {
    const payloads: Array<Record<string, unknown>> = []
    const built = build({
      modelId: 'admin-added-model',
      vendor: null,
      fetch: async (_input, init) => {
        payloads.push(await new Response(init?.body).json())
        return sseResponse('admin-added-model')
      },
    })

    await providerFor(built).streamSimple(built.model, context, { reasoning: 'high' }).result()

    expect(built.model).toMatchObject({ id: 'admin-added-model', compat: undefined, thinkingLevelMap: undefined })
    expect(payloads).toHaveLength(1)
    expect(payloads[0]).toMatchObject({ model: 'admin-added-model' })
    expect(payloads[0]).not.toHaveProperty('thinking')
    expect(payloads[0]).not.toHaveProperty('chat_template_kwargs')
    expect(payloads[0]).toMatchObject({ reasoning_effort: 'high' })
  })
})

describe('buildConfidentialModel attestation failures', () => {
  it('restores a stable secret-free attestation failure after Pi masks the fetch error', async () => {
    const original = Object.assign(new Error('measurement mismatch: sk-live-secret'), {
      name: 'AttestationError',
    })
    const built = build({
      fetch: async () => {
        throw new Error('transport wrapper', { cause: original })
      },
    })

    const events = await collectEvents(built)
    const terminal = events.find((event) => event.type === 'error')

    expect(terminal).toMatchObject({
      type: 'error',
      error: { errorMessage: 'Confidential model attestation failed.' },
    })
    expect(JSON.stringify(events)).not.toContain('sk-live-secret')
  })
})
