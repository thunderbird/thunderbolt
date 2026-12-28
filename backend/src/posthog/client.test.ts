/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { clearSettingsCache } from '@/config/settings'
import { isPosthogRequest } from '@/test-utils/posthog'
import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test'
import type { PostHog } from 'posthog-node'
import * as client from './client'

type FetchCall = {
  url: string
  options: RequestInit
  body: any
}

const parsePostHogRequestBody = async (body: BodyInit | null | undefined): Promise<unknown> => {
  if (!body) {
    return null
  }
  if (typeof body === 'string') {
    return JSON.parse(body)
  }
  if (body instanceof Blob) {
    const compressed = new Uint8Array(await body.arrayBuffer())
    return JSON.parse(new TextDecoder().decode(Bun.gunzipSync(compressed)))
  }
  return body
}

describe('PostHog AI error egress privacy', () => {
  let capturedFetches: FetchCall[] = []
  let mockFetch: typeof fetch
  let phClient: PostHog | undefined
  let originalPostHogApiKey: string | undefined
  let originalPostHogHost: string | undefined

  beforeEach(() => {
    capturedFetches = []
    originalPostHogApiKey = process.env.POSTHOG_API_KEY
    originalPostHogHost = process.env.POSTHOG_HOST
    process.env.POSTHOG_API_KEY = 'test-key'
    process.env.POSTHOG_HOST = 'https://us.i.posthog.com'
    clearSettingsCache()

    const captureFetch = async (input: RequestInfo | URL, options: RequestInit = {}): Promise<Response> => {
      const url = input instanceof Request ? input.url : input.toString()
      capturedFetches.push({
        url,
        options,
        body: await parsePostHogRequestBody(options.body),
      })

      return new Response(JSON.stringify({ status: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    mockFetch = Object.assign(captureFetch, { preconnect: () => {} })
  })

  afterEach(async () => {
    await phClient?.shutdown(100)
    if (originalPostHogApiKey === undefined) {
      delete process.env.POSTHOG_API_KEY
    } else {
      process.env.POSTHOG_API_KEY = originalPostHogApiKey
    }
    if (originalPostHogHost === undefined) {
      delete process.env.POSTHOG_HOST
    } else {
      process.env.POSTHOG_HOST = originalPostHogHost
    }
    clearSettingsCache()
    client.clearPostHogClient()
    capturedFetches = []
  })

  it('keeps aggregate metrics without account, request, trace, or content data', async () => {
    phClient = client.getPostHogClient(mockFetch)
    const model = 'claude-opus-5-5'
    const rawError = JSON.stringify({
      status: 400,
      code: 'context_length_exceeded',
      message: 'sensitive prompt fragment',
      error: { message: 'sensitive prompt fragment' },
      requestID: 'provider-request-private',
    })

    phClient.capture({
      distinctId: 'user-1',
      event: '$ai_generation',
      groups: { organization: 'private-organization' },
      properties: {
        $ai_error: rawError,
        $ai_model: model,
        $ai_input_tokens: 4,
        $ai_trace_id: 'private-ledger-event',
        errorType: 'private-provider-error-type',
        errorCode: 'private-provider-error-code',
        $ai_tools: [{ description: 'sensitive prompt fragment' }],
        $ai_model_parameters: { stop: 'sensitive prompt fragment' },
        $set: { email: 'private@example.com' },
        accountId: 'user-1',
        $process_person_profile: true,
      },
    })
    phClient.capture({
      distinctId: 'user-1',
      event: 'inference_upstream_error',
      properties: {
        $ai_error: rawError,
        status: 400,
      },
    })
    phClient.capture({
      distinctId: 'user-1',
      event: '$ai_generation',
      properties: {
        $ai_error: 'not-json',
        $ai_model: 'ft:account-private-model',
        model: 'ft:account-private-model',
      },
    })

    await Bun.sleep(0)
    await phClient.flush()

    const events = capturedFetches
      .filter((call) => isPosthogRequest(call.url))
      .flatMap((call) => call.body?.batch || [call.body])
    const aiEvent = events.find((event) => event.event === '$ai_generation' && event.properties.$ai_model === model)
    const droppedAiErrorEvent = events.find(
      (event) => event.event === '$ai_generation' && event.properties.$ai_model === undefined,
    )
    const inferenceErrorEvent = events.find((event) => event.event === 'inference_upstream_error')

    expect(aiEvent.properties).not.toHaveProperty('$ai_error')
    expect(aiEvent.properties.$ai_model).toBe(model)
    expect(aiEvent.properties.$ai_input_tokens).toBe(4)
    expect('$ai_error' in droppedAiErrorEvent.properties).toBe(false)
    expect(inferenceErrorEvent.properties).not.toHaveProperty('$ai_error')
    expect(inferenceErrorEvent.properties.status).toBe(400)
    expect(events).toHaveLength(3)
    expect(new Set(events.map((event) => event.distinct_id)).size).toBe(3)
    for (const event of events) {
      expect(event.distinct_id).toMatch(/^[\da-f-]{36}$/)
      expect(event.properties.$process_person_profile).toBe(false)
    }
    const payload = JSON.stringify(events)
    for (const privateValue of [
      'user-1',
      'private-organization',
      'private-ledger-event',
      'private-provider-error-type',
      'private-provider-error-code',
      'provider-request-private',
      'private@example.com',
      'sensitive prompt fragment',
      'ft:account-private-model',
    ]) {
      expect(payload).not.toContain(privateValue)
    }
  })
})

describe('captureInferenceError', () => {
  it('is a no-op when PostHog is unconfigured', () => {
    const configuredSpy = spyOn(client, 'isPostHogConfigured').mockReturnValue(false)
    const clientSpy = spyOn(client, 'getPostHogClient')

    client.captureInferenceError({
      provider: 'anthropic',
      status: 400,
      errorKind: 'bad_request',
    })

    expect(clientSpy).not.toHaveBeenCalled()
    configuredSpy.mockRestore()
    clientSpy.mockRestore()
  })

  it('captures an inference_upstream_error event with body-free structured metadata', () => {
    const capture = jest.fn()
    const configuredSpy = spyOn(client, 'isPostHogConfigured').mockReturnValue(true)
    const clientSpy = spyOn(client, 'getPostHogClient').mockReturnValue({ capture } as unknown as PostHog)

    client.captureInferenceError({
      provider: 'anthropic',
      status: 400,
      errorKind: 'context_length',
      model: 'opus-4.8',
      phase: 'stream',
    })

    expect(capture).toHaveBeenCalledWith({
      event: 'inference_upstream_error',
      properties: {
        provider: 'anthropic',
        status: 400,
        errorKind: 'context_length',
        model: 'opus-4.8',
        phase: 'stream',
      },
    })
    configuredSpy.mockRestore()
    clientSpy.mockRestore()
  })
})

expect.extend({
  toBeNullOrUndefined(received: any) {
    const pass = received === null || received === undefined
    return {
      pass,
      message: () =>
        pass
          ? `Expected ${received} not to be null or undefined`
          : `Expected ${received} to be null or undefined, but got ${typeof received}`,
    }
  },
})
