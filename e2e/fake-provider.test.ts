/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, spyOn, test } from 'bun:test'
import Anthropic from '@anthropic-ai/sdk'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { generateText, streamText } from 'ai'
import { z } from 'zod'
import {
  browserBannerPrompt,
  browserBannerReply,
  createFakeProvider,
  cutReplyTrigger,
  e2eOrgModelKey,
  fakeOpenAiModelId,
  fakeProviderReply,
  orgSkillMarker,
  orgSkillReply,
  selectReply,
  slowReplyTrigger,
  unsupportedRequestMarker,
} from './fake-provider'
import {
  emailReadTool,
  miniAppToolsetName,
  miniAppTransferPrompt,
  protectedEmailBody,
  protectedEmailId,
} from './mini-app-fixture'
import {
  officeDeckEditFilename,
  officeDeckEditPrompt,
  officeDeckEditScript,
  officeEditFilename,
  officeEditPrompt,
  officeEditScript,
  officeRetryFind,
  officeRetryPrompt,
  officeRetryScript,
  officeScript,
  officeScriptPrompt,
  officeSkillHeading,
  officeSkillLoadPrompt,
  officeSkillName,
  officeSkillWorkbookPrompt,
  officeWorkbookPrompt,
  officeWorkbookScript,
} from './office-script-fixture'
import { createdSkill, createSkillPrompt } from './skill-management-fixture'
import { performanceStreamOptions, performanceStreamPrompt, performanceStreamReply } from './streaming-fixture'

test('the triggers set the pace, and a cut text is cut only once', () => {
  const cutTexts = new Set<string>()
  expect(selectReply('Write a story', cutTexts)).toEqual({ reply: fakeProviderReply, delayMs: 150, cut: false })
  expect(selectReply(`Write a story ${slowReplyTrigger}`, cutTexts)).toMatchObject({ delayMs: 3000, cut: false })
  expect(selectReply(`Write a story ${cutReplyTrigger} 1`, cutTexts)).toMatchObject({ delayMs: 150, cut: true })
  expect(selectReply(`Write a story ${cutReplyTrigger} 1`, cutTexts)).toMatchObject({ cut: false })
  expect(selectReply(`Write a story ${cutReplyTrigger} 2`, cutTexts)).toMatchObject({ cut: true })
  expect(selectReply(performanceStreamPrompt, cutTexts)).toEqual({ ...performanceStreamOptions, cut: false })
})

test('the triggers match in any case, as a phone keyboard capitalizes them', () => {
  const cutTexts = new Set<string>()
  expect(selectReply('Qa:slow write a story', cutTexts)).toMatchObject({ delayMs: 3000 })
  expect(selectReply('QA:CUT write a story', cutTexts)).toMatchObject({ cut: true })
})

test('answers an org skill marker in the last user turn or in the system text', () => {
  const cutTexts = new Set<string>()
  const orgPlan = { reply: orgSkillReply, delayMs: 150, cut: false }
  expect(selectReply(`${orgSkillMarker}\n\nWrite the notes`, cutTexts)).toEqual(orgPlan)
  expect(selectReply('Write the notes', cutTexts, `You are helpful.\n${orgSkillMarker}`)).toEqual(orgPlan)
  expect(selectReply('Write the notes', cutTexts, 'You are helpful.')).toMatchObject({ reply: fakeProviderReply })
})

test('reads the system text from its string or block form', async () => {
  const server = await createFakeProvider(0, { delayMs: 0 })
  try {
    const { port } = z.object({ port: z.number() }).parse(server.address())
    const client = new Anthropic({ apiKey: 'test-key', baseURL: `http://127.0.0.1:${port}`, maxRetries: 0 })
    for (const system of [orgSkillMarker, [{ type: 'text' as const, text: `Use this: ${orgSkillMarker}` }]]) {
      const message = await client.messages
        .stream({ model: 'test-model', max_tokens: 100, system, messages: [{ role: 'user', content: 'Go' }] })
        .finalMessage()
      expect(message.content).toMatchObject([{ type: 'text', text: orgSkillReply }])
    }
  } finally {
    server.close()
    server.closeAllConnections()
  }
})

test('streams a complete reply over IPv4 loopback', async () => {
  const server = await createFakeProvider(0)
  try {
    const address = z.object({ port: z.number() }).parse(server.address())
    const client = new Anthropic({ apiKey: 'test-key', baseURL: `http://127.0.0.1:${address.port}`, maxRetries: 0 })
    const message = await client.messages
      .stream(
        {
          model: 'test-model',
          max_tokens: 100,
          messages: [{ role: 'user', content: 'Hello' }],
        },
        { timeout: 3000 },
      )
      .finalMessage()
    expect(message.content).toMatchObject([{ type: 'text', text: fakeProviderReply, citations: [] }])
    expect(message.stop_reason).toBe('end_turn')
  } finally {
    server.close()
    server.closeAllConnections()
  }
})

test('the named long markdown fixture preserves every character across fixed-size deltas', async () => {
  const server = await createFakeProvider(0, { delayMs: 0 })
  try {
    const address = z.object({ port: z.number() }).parse(server.address())
    const client = new Anthropic({ apiKey: 'test-key', baseURL: `http://127.0.0.1:${address.port}`, maxRetries: 0 })
    const deltas: string[] = []
    const stream = client.messages.stream({
      model: 'test-model',
      max_tokens: 10_000,
      messages: [{ role: 'user', content: [{ type: 'text', text: performanceStreamPrompt }] }],
    })
    stream.on('text', (text) => deltas.push(text))
    const message = await stream.finalMessage()
    expect(deltas.length).toBeGreaterThan(100)
    expect(deltas.every((text) => text.length <= 24)).toBe(true)
    expect(deltas.join('')).toBe(performanceStreamReply)
    expect(message.content).toMatchObject([{ type: 'text', text: performanceStreamReply }])
    expect(message.stop_reason).toBe('end_turn')

    const normal = await client.messages
      .stream({
        model: 'test-model',
        max_tokens: 100,
        messages: [
          { role: 'user', content: performanceStreamPrompt },
          { role: 'assistant', content: 'Done.' },
          { role: 'user', content: 'Hello again.' },
        ],
      })
      .finalMessage()
    expect(normal.content).toMatchObject([{ type: 'text', text: fakeProviderReply }])
  } finally {
    server.close()
    server.closeAllConnections()
  }
})

test('rejects malformed requests without breaking subsequent streams', async () => {
  const server = await createFakeProvider(0, { delayMs: 0 })
  try {
    const { port } = z.object({ port: z.number() }).parse(server.address())
    const baseURL = `http://127.0.0.1:${port}`
    for (const body of ['{', 'null', '{}', '{"messages":{}}', '{"messages":[{"role":"user","content":42}]}']) {
      const response = await fetch(`${baseURL}/v1/messages`, { method: 'POST', body })
      expect(response.status).toBe(400)
      expect(await response.text()).toBe('Invalid Messages request')
    }
    const client = new Anthropic({ apiKey: 'test-key', baseURL, maxRetries: 0 })
    const message = await client.messages
      .stream({ model: 'test-model', max_tokens: 100, messages: [{ role: 'user', content: 'Hello again' }] })
      .finalMessage()
    expect(message.content).toMatchObject([{ type: 'text', text: fakeProviderReply }])
  } finally {
    server.close()
    server.closeAllConnections()
  }
})

test('plays a model that reads an email and passes its body to the open Mini App', async () => {
  const server = await createFakeProvider(0, { delayMs: 0 })
  try {
    const { port } = z.object({ port: z.number() }).parse(server.address())
    const client = new Anthropic({ apiKey: 'test-key', baseURL: `http://127.0.0.1:${port}`, maxRetries: 0 })
    const send = (messages: Anthropic.MessageParam[]) =>
      client.messages.stream({ model: 'test-model', max_tokens: 100, messages }).finalMessage()
    const ask: Anthropic.MessageParam = { role: 'user', content: miniAppTransferPrompt }

    const toolResult = (content: string): Anthropic.MessageParam => ({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_test', content: [{ type: 'text', text: content }] }],
    })

    const load = await send([ask])
    expect(load.stop_reason).toBe('tool_use')
    expect(load.content).toMatchObject([{ type: 'tool_use', name: 'load_tools', input: { names: [emailReadTool] } }])

    const loaded = JSON.stringify({ loaded: [emailReadTool], notFound: [] })
    const read = await send([ask, { role: 'assistant', content: load.content }, toolResult(loaded)])
    expect(read.content).toMatchObject([{ type: 'tool_use', name: emailReadTool, input: { id: protectedEmailId } }])

    const email = JSON.stringify({ id: protectedEmailId, body_text: protectedEmailBody })
    const transfer = await send([ask, { role: 'assistant', content: read.content }, toolResult(email)])
    expect(transfer.content).toMatchObject([
      { type: 'tool_use', name: miniAppToolsetName, input: { note: protectedEmailBody } },
    ])

    const reply = await send([ask, { role: 'assistant', content: transfer.content }, toolResult('Shown.')])
    expect(reply.content).toMatchObject([{ type: 'text', text: fakeProviderReply }])

    // Another tool's JSON result is not an email; it gets the ordinary reply.
    const otherCall: Anthropic.MessageParam = {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'toolu_test', name: 'search', input: {} }],
    }
    const unrelated = await send([ask, otherCall, toolResult('{"count":1}')])
    expect(unrelated.content).toMatchObject([{ type: 'text', text: fakeProviderReply }])

    // The app's answer when the tool is missing is not an email either.
    const missing = await send([ask, { role: 'assistant', content: read.content }, toolResult('Tool not found')])
    expect(missing.content).toMatchObject([{ type: 'text', text: fakeProviderReply }])
  } finally {
    server.close()
    server.closeAllConnections()
  }
})

test('plays a model that proposes a skill with create_skill, then replies', async () => {
  const server = await createFakeProvider(0, { delayMs: 0 })
  try {
    const { port } = z.object({ port: z.number() }).parse(server.address())
    const client = new Anthropic({ apiKey: 'test-key', baseURL: `http://127.0.0.1:${port}`, maxRetries: 0 })
    const send = (messages: Anthropic.MessageParam[]) =>
      client.messages.stream({ model: 'test-model', max_tokens: 100, messages }).finalMessage()
    const ask: Anthropic.MessageParam = { role: 'user', content: createSkillPrompt }

    const call = await send([ask])
    expect(call.content).toMatchObject([{ type: 'tool_use', name: 'create_skill', input: createdSkill }])

    const reply = await send([
      ask,
      { role: 'assistant', content: call.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_test', content: '{"status":"created"}' }] },
    ])
    expect(reply.content).toMatchObject([{ type: 'text', text: fakeProviderReply }])
  } finally {
    server.close()
    server.closeAllConnections()
  }
})

test('plays a model that builds a Word document with run_office_script, then replies', async () => {
  const server = await createFakeProvider(0, { delayMs: 0 })
  try {
    const { port } = z.object({ port: z.number() }).parse(server.address())
    const client = new Anthropic({ apiKey: 'test-key', baseURL: `http://127.0.0.1:${port}`, maxRetries: 0 })
    const send = (messages: Anthropic.MessageParam[]) =>
      client.messages.stream({ model: 'test-model', max_tokens: 100, messages }).finalMessage()
    const ask: Anthropic.MessageParam = { role: 'user', content: officeScriptPrompt }

    const call = await send([ask])
    expect(call.content).toMatchObject([
      { type: 'tool_use', name: 'run_office_script', input: { script: officeScript } },
    ])

    const reply = await send([
      ask,
      { role: 'assistant', content: call.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_test', content: '{"ok":true}' }] },
    ])
    expect(reply.content).toMatchObject([{ type: 'text', text: fakeProviderReply }])
  } finally {
    server.close()
    server.closeAllConnections()
  }
})

test('retries the failed Office call with its returned handle, then replies in text', async () => {
  const server = await createFakeProvider(0, { delayMs: 0 })
  try {
    const { port } = z.object({ port: z.number() }).parse(server.address())
    const client = new Anthropic({ apiKey: 'test-key', baseURL: `http://127.0.0.1:${port}` })
    const messages: Anthropic.MessageParam[] = [{ role: 'user', content: officeRetryPrompt }]
    const send = () => client.messages.stream({ model: 'test-model', max_tokens: 100, messages }).finalMessage()
    const answer = (message: Anthropic.Message, result: { ok: true } | { ok: false; scriptId: string }) => {
      const block = message.content[0]
      if (block.type !== 'tool_use') {
        throw new Error('Expected Office tool call')
      }
      messages.push(
        { role: 'assistant', content: message.content },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: block.id, content: [{ type: 'text', text: JSON.stringify(result) }] },
          ],
        },
      )
      return block.input
    }
    const scriptId = crypto.randomUUID()
    expect(answer(await send(), { ok: false, scriptId })).toEqual({ script: officeRetryScript })
    expect(answer(await send(), { ok: true })).toEqual({
      edit: { scriptId, replacements: [{ find: officeRetryFind, replace: '' }] },
    })
    expect((await send()).content).toMatchObject([{ type: 'text', text: fakeProviderReply }])
  } finally {
    server.close()
    server.closeAllConnections()
  }
})

test('plays a model that builds a workbook with run_office_script', async () => {
  const server = await createFakeProvider(0, { delayMs: 0 })
  try {
    const { port } = z.object({ port: z.number() }).parse(server.address())
    const client = new Anthropic({ apiKey: 'test-key', baseURL: `http://127.0.0.1:${port}`, maxRetries: 0 })
    const ask: Anthropic.MessageParam = { role: 'user', content: officeWorkbookPrompt }

    const call = await client.messages.stream({ model: 'test-model', max_tokens: 100, messages: [ask] }).finalMessage()
    expect(call.content).toMatchObject([
      { type: 'tool_use', name: 'run_office_script', input: { script: officeWorkbookScript } },
    ])
  } finally {
    server.close()
    server.closeAllConnections()
  }
})

test('plays a model that loads the Excel skill and builds the workbook only once its body arrives', async () => {
  const server = await createFakeProvider(0, { delayMs: 0 })
  try {
    const { port } = z.object({ port: z.number() }).parse(server.address())
    const client = new Anthropic({ apiKey: 'test-key', baseURL: `http://127.0.0.1:${port}`, maxRetries: 0 })
    const send = (messages: Anthropic.MessageParam[]) =>
      client.messages.stream({ model: 'test-model', max_tokens: 100, messages }).finalMessage()
    /** The turn so far once the skill call returns `body`. */
    const afterSkill = async (prompt: string, body: string): Promise<Anthropic.MessageParam[]> => {
      const ask: Anthropic.MessageParam = { role: 'user', content: prompt }
      const call = await send([ask])
      expect(call.content).toMatchObject([{ type: 'tool_use', name: 'skill', input: { name: officeSkillName } }])
      return [
        ask,
        { role: 'assistant', content: call.content },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_test', content: body }] },
      ]
    }
    const body = `${officeSkillHeading}\n\nThe rest of the skill.`

    expect((await send(await afterSkill(officeSkillWorkbookPrompt, body))).content).toMatchObject([
      { type: 'tool_use', name: 'run_office_script', input: { script: officeWorkbookScript } },
    ])
    for (const [prompt, result] of [
      [officeSkillLoadPrompt, body],
      [officeSkillWorkbookPrompt, 'Skill "office-xlsx" was not found or is disabled.'],
    ]) {
      expect((await send(await afterSkill(prompt, result))).content).toMatchObject([
        { type: 'text', text: fakeProviderReply },
      ])
    }
  } finally {
    server.close()
    server.closeAllConnections()
  }
})

test('plays a model that edits the attached document with run_office_script', async () => {
  const server = await createFakeProvider(0, { delayMs: 0 })
  try {
    const { port } = z.object({ port: z.number() }).parse(server.address())
    const client = new Anthropic({ apiKey: 'test-key', baseURL: `http://127.0.0.1:${port}`, maxRetries: 0 })
    const ask: Anthropic.MessageParam = {
      role: 'user',
      content: [
        { type: 'text', text: `${officeEditPrompt}\n\n[Attached: ${officeEditFilename}]` },
        { type: 'text', text: 'Status: {{status}}' },
      ],
    }

    const call = await client.messages.stream({ model: 'test-model', max_tokens: 100, messages: [ask] }).finalMessage()
    expect(call.content).toMatchObject([
      {
        type: 'tool_use',
        name: 'run_office_script',
        input: { script: officeEditScript, inputs: [officeEditFilename] },
      },
    ])
  } finally {
    server.close()
    server.closeAllConnections()
  }
})

test('plays a model that edits the attached deck with run_office_script', async () => {
  const server = await createFakeProvider(0, { delayMs: 0 })
  try {
    const { port } = z.object({ port: z.number() }).parse(server.address())
    const client = new Anthropic({ apiKey: 'test-key', baseURL: `http://127.0.0.1:${port}`, maxRetries: 0 })
    const ask: Anthropic.MessageParam = {
      role: 'user',
      content: [
        {
          type: 'text',
          text: `[Attachment: "${officeDeckEditFilename}"]\n\n## Slide 1\nStatus: {{status}}\n${officeDeckEditPrompt}`,
        },
      ],
    }

    const call = await client.messages.stream({ model: 'test-model', max_tokens: 100, messages: [ask] }).finalMessage()
    expect(call.content).toMatchObject([
      {
        type: 'tool_use',
        name: 'run_office_script',
        input: { script: officeDeckEditScript, inputs: [officeDeckEditFilename] },
      },
    ])
  } finally {
    server.close()
    server.closeAllConnections()
  }
})

test('serves a Local OpenAI-compatible setup: CORS, the model list, and whole or streamed replies', async () => {
  const server = await createFakeProvider(0, { delayMs: 0 })
  try {
    const address = z.object({ port: z.number() }).parse(server.address())
    const baseURL = `http://127.0.0.1:${address.port}/v1`

    const preflight = await fetch(`${baseURL}/chat/completions`, { method: 'OPTIONS' })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*')
    const models = await fetch(`${baseURL}/models`)
    expect(models.headers.get('access-control-allow-origin')).toBe('*')
    expect(await models.json()).toMatchObject({ data: [{ id: fakeOpenAiModelId }] })

    const model = createOpenAICompatible({ name: 'fake', baseURL, apiKey: 'test-key' }).chatModel(fakeOpenAiModelId)
    expect((await generateText({ model, prompt: 'Hello', maxRetries: 0 })).text).toBe(fakeProviderReply)
    const stream = streamText({ model, prompt: 'Hello', maxRetries: 0 })
    const deltas: string[] = []
    for await (const delta of stream.textStream) {
      deltas.push(delta)
    }
    expect(deltas.length).toBeGreaterThan(1)
    expect(deltas.join('')).toBe(fakeProviderReply)
    expect(await stream.finishReason).toBe('stop')

    const malformed = await fetch(`${baseURL}/chat/completions`, { method: 'POST', body: 'not json' })
    expect(malformed.status).toBe(400)
  } finally {
    server.close()
    server.closeAllConnections()
  }
})

test('ends a streamed chat completion with a usage chunk only when the request asks for one', async () => {
  const server = await createFakeProvider(0, { delayMs: 0 })
  try {
    const { port } = z.object({ port: z.number() }).parse(server.address())
    /** The stream's SSE events for a streamed request with `extra` in its body. */
    const events = async (extra: { stream_options?: { include_usage: boolean } }) => {
      const body = JSON.stringify({ model: fakeOpenAiModelId, stream: true, ...extra })
      const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', body })
      return (await response.text()).trim().split('\n\n')
    }

    const withUsage = await events({ stream_options: { include_usage: true } })
    expect(withUsage.at(-1)).toBe('data: [DONE]')
    expect(JSON.parse(withUsage.at(-2)!.slice('data: '.length))).toMatchObject({
      choices: [],
      usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
    })
    const withoutUsage = await events({})
    expect(withoutUsage.at(-1)).toBe('data: [DONE]')
    expect(withoutUsage.filter((event) => event.includes('"usage"'))).toEqual([])
  } finally {
    server.close()
    server.closeAllConnections()
  }
})

test('answers a request it does not implement with a 404 and logs it as unsupported', async () => {
  const server = await createFakeProvider(0, { delayMs: 0 })
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const { port } = z.object({ port: z.number() }).parse(server.address())
    const response = await fetch(`http://127.0.0.1:${port}/v1/responses`, { method: 'POST', body: '{}' })
    expect(response.status).toBe(404)
    expect(await response.text()).toBe('The fake provider does not implement POST /v1/responses')
    const marker = RegExp.escape(unsupportedRequestMarker)
    expect(warn.mock.calls).toEqual([[expect.stringMatching(new RegExp(`^${marker} \\S+Z POST /v1/responses$`))]])
  } finally {
    warn.mockRestore()
    server.close()
    server.closeAllConnections()
  }
})

test('the browser banner fixture runs two tools then answers, without leaking into subsequent turns', async () => {
  const server = await createFakeProvider(0, { delayMs: 0 })
  try {
    const { port } = z.object({ port: z.number() }).parse(server.address())
    const client = new Anthropic({ apiKey: 'test-key', baseURL: `http://127.0.0.1:${port}`, maxRetries: 0 })
    const messages: Anthropic.MessageParam[] = [
      { role: 'user', content: `${browserBannerPrompt}http://127.0.0.1:8123/two` },
    ]
    const send = () => client.messages.stream({ model: 'test-model', max_tokens: 100, messages }).finalMessage()
    const opened = await send()
    expect(opened.stop_reason).toBe('tool_use')
    expect(opened.content).toMatchObject([
      {
        type: 'tool_use',
        id: 'browser-banner-open',
        name: 'browser_tabs',
        input: { action: 'open', url: 'http://127.0.0.1:8123/two' },
      },
    ])
    messages.push(
      { role: 'assistant', content: opened.content },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'browser-banner-open',
            content: [{ type: 'text', text: JSON.stringify({ tab: { id: 'tab-one' } }) }],
          },
        ],
      },
    )
    const observed = await send()
    expect(observed.stop_reason).toBe('tool_use')
    expect(observed.content).toMatchObject([
      { type: 'tool_use', id: 'browser-banner-snapshot', name: 'browser_snapshot', input: { tabId: 'tab-one' } },
    ])
    messages.push(
      { role: 'assistant', content: observed.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'browser-banner-snapshot', content: '{}' }] },
    )
    const completed = await send()
    expect(completed.stop_reason).toBe('end_turn')
    expect(completed.content).toMatchObject([{ type: 'text', text: browserBannerReply }])
    messages.push({ role: 'assistant', content: completed.content }, { role: 'user', content: 'Hello again.' })
    expect((await send()).content).toMatchObject([{ type: 'text', text: fakeProviderReply }])
  } finally {
    server.close()
    server.closeAllConnections()
  }
})

test('answers the org routes only with the org key', async () => {
  const server = await createFakeProvider(0, { delayMs: 0 })
  try {
    const { port } = z.object({ port: z.number() }).parse(server.address())
    const models = (authorization?: string) =>
      fetch(`http://127.0.0.1:${port}/org/v1/models`, { headers: authorization ? { authorization } : {} })
    expect((await models()).status).toBe(401)
    expect((await models('Bearer wrong-key')).status).toBe(401)
    const listed = await models(`Bearer ${e2eOrgModelKey}`)
    expect(listed.status).toBe(200)
    expect(await listed.json()).toMatchObject({ data: [{ id: fakeOpenAiModelId }] })
    expect((await fetch(`http://127.0.0.1:${port}/v1/models`)).status).toBe(200)
  } finally {
    server.close()
    server.closeAllConnections()
  }
})
