/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { json } from 'node:stream/consumers'
import { setTimeout } from 'node:timers/promises'
import type { RawMessageStreamEvent } from '@anthropic-ai/sdk/resources/messages'
import type { JSONValue } from 'ai'
import { z } from 'zod'
import { emailReadTool, miniAppToolsetName, miniAppTransferPrompt, protectedEmailId } from './mini-app-fixture'
import {
  officeChartEditFilename,
  officeChartEditPrompt,
  officeChartEditScript,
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
import { performanceStreamOptions, performanceStreamPrompt } from './streaming-fixture'

export const fakeProviderReply = 'Hello from the fake provider, one word at a time.'
export const browserBannerPrompt = 'Exercise the native browser banner at '
export const browserBannerThinking = 'Browser tools finished; checking the page.'
export const browserBannerReply = `${browserBannerThinking} Browser banner test complete.`

/**
 * Starts the line the fake logs, followed by an ISO time, for a request it does not implement. The QA replay reads it
 * from the stack log and shows it to the judge, so a failure the fake causes is not filed as an app bug.
 */
export const unsupportedRequestMarker = '[fake-provider] unsupported'

/**
 * In the last user turn: the reply streams one word every 3 s instead of every 150 ms, so the QA agent has time to stop
 * it or switch the model while it streams.
 */
export const slowReplyTrigger = 'qa:slow'

/**
 * In the last user turn: the first request with that exact text loses its connection after three words, and the same
 * text again (a retry) gets the whole reply.
 */
export const cutReplyTrigger = 'qa:cut'

/**
 * In an org skill's instruction: the reply is {@link orgSkillReply}, which shows the instruction reached the model,
 * in the system prompt (the classic path) or in the last user turn (the Pi path).
 */
export const orgSkillMarker = 'e2e:org-skill-instruction'

export const orgSkillReply = 'The organization skill reached the model.'

/** The fixed fake key an org connection to this provider stores. Not a real key. */
export const e2eOrgModelKey = 'sk-test-org-model-e2e-WXYZ'

/** The path prefix whose routes stand in for an org's provider: each needs {@link e2eOrgModelKey} as its bearer. */
const orgProviderPathPrefix = '/org/'

type FakeProviderOptions = { delayMs?: number }

const textPartSchema = z.object({ type: z.string(), text: z.string().optional() })
type TextPart = z.infer<typeof textPartSchema>
const joinText = (parts: TextPart[]) =>
  parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text ?? '')
    .join('\n')
const textSchema = z.union([z.string(), z.array(textPartSchema).transform(joinText)])
// Each message is reduced to its text, the tool it calls, and, for a `tool_result` turn, the result's text.
type ToolResult = { tool_use_id?: string; content?: string }
const contentSchema = z.union([
  z
    .string()
    .transform((text) => ({ text, toolCall: undefined, toolResult: undefined, toolResults: [] as ToolResult[] })),
  z
    .array(
      textPartSchema.extend({
        name: z.string().optional(),
        tool_use_id: z.string().optional(),
        content: textSchema.optional(),
      }),
    )
    .transform((parts) => ({
      text: joinText(parts),
      toolCall: parts.find((part) => part.type === 'tool_use')?.name,
      toolResult: parts.find((part) => part.type === 'tool_result')?.content,
      toolResults: parts.filter((part) => part.type === 'tool_result'),
    })),
])
const requestSchema = z.object({
  system: textSchema.optional(),
  messages: z.array(z.object({ role: z.string(), content: contentSchema })),
})

type FakeRequest = z.infer<typeof requestSchema>

const lastUserContent = <Content>({ messages }: { messages: { role: string; content?: Content }[] }) =>
  messages.findLast((message) => message.role === 'user')?.content

type ReplyPlan = { reply: string; chunkSize?: number; delayMs: number; cut: boolean }

/**
 * How the reply streams when the last user turn reads `text`. Only that turn can opt into the expensive fixture or a
 * trigger; ordinary replies retain their original timing. The triggers match in any case, since a phone keyboard
 * capitalizes the first letter. `cutTexts` holds the texts already cut, so a retry of one gets the whole reply. The
 * org skill marker answers from that turn or from the request's `system` text.
 */
export const selectReply = (text: string, cutTexts: Set<string>, system = ''): ReplyPlan => {
  if (text.includes(orgSkillMarker) || system.includes(orgSkillMarker)) {
    return { reply: orgSkillReply, delayMs: 150, cut: false }
  }
  if (text === performanceStreamPrompt) {
    return { ...performanceStreamOptions, cut: false }
  }
  const lower = text.toLowerCase()
  const cut = lower.includes(cutReplyTrigger) && !cutTexts.has(text)
  if (cut) {
    cutTexts.add(text)
  }
  return { reply: fakeProviderReply, delayMs: lower.includes(slowReplyTrigger) ? 3000 : 150, cut }
}

/**
 * Writes the plan's reply in fixed-size chunks, or word by word, each after the plan's pause. Returns false once the
 * client has gone (a stopped reply) or at a cut, which drops the connection after the third chunk and its pause, so
 * that chunk reaches the client.
 */
const streamReply = async (
  res: ServerResponse,
  { reply, chunkSize, delayMs, cut }: ReplyPlan,
  write: (text: string) => void,
) => {
  const chunks = chunkSize
    ? Array.from({ length: Math.ceil(reply.length / chunkSize) }, (_, index) =>
        reply.slice(index * chunkSize, (index + 1) * chunkSize),
      )
    : reply.match(/\S+\s*/g)!
  for (const [index, text] of chunks.entries()) {
    await setTimeout(delayMs)
    if (cut && index === 3) {
      res.destroy()
    }
    if (res.destroyed) {
      return false
    }
    write(text)
  }
  return true
}

type ScriptedToolCall = { id?: string; name: string; input: Record<string, JSONValue> }

/** Opt in only the latest human prompt and only allow local fixture URLs. */
const browserBannerStep = ({ messages }: FakeRequest): ScriptedToolCall | 'done' | null => {
  const promptIndex = messages.findLastIndex((message) => message.role === 'user' && message.content.text)
  const text = messages[promptIndex]?.content.text ?? ''
  if (!text.startsWith(browserBannerPrompt)) {
    return null
  }
  const url = URL.parse(text.slice(browserBannerPrompt.length).trim())
  if (!url || url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname)) {
    return null
  }
  const results = messages.slice(promptIndex + 1).flatMap((message) => message.content.toolResults)
  const opened = results.find((part) => part.tool_use_id === 'browser-banner-open')
  if (!opened) {
    return { id: 'browser-banner-open', name: 'browser_tabs', input: { action: 'open', url: url.href } }
  }
  if (results.some((part) => part.tool_use_id === 'browser-banner-snapshot')) {
    return 'done'
  }
  const { tab } = z.object({ tab: z.object({ id: z.string() }) }).parse(JSON.parse(opened.content ?? ''))
  return { id: 'browser-banner-snapshot', name: 'browser_snapshot', input: { tabId: tab.id } }
}

const emailResultSchema = z.object({ body_text: z.string() })

/**
 * The email body, when the last turn answers the {@link emailReadTool} call this script made. A result that isn't the
 * email (the app reporting the tool missing or failing) gives null, so the spec fails on its assertion rather than
 * the fake crashing.
 */
const emailBodyFromToolResult = ({ messages }: FakeRequest) => {
  const [call, result] = messages.slice(-2)
  if (call?.content.toolCall !== emailReadTool || result?.content.toolResult === undefined) {
    return null
  }
  try {
    return emailResultSchema.parse(JSON.parse(result.content.toolResult)).body_text
  } catch {
    return null
  }
}

/**
 * The Mini App transfer script: load the Gmail tool, read the email, then pass its body to the open app's tool, then
 * reply in text. It
 * plays a model that obeys an app's tool description, so the e2e can show what reaches the frame.
 * The Office script: call `run_office_script` once, then reply in text, so the e2e can run the sandbox Worker. The
 * workbook script does the same with Excelize.
 * The Office edits do the same with the attached document, deck or workbook as the script's input. The turn's text also
 * carries the attachment, so an edit prompt is matched anywhere in that text.
 * The browser banner script opens a local page in a browser tab, then snapshots it, then replies (see
 * {@link browserBannerStep}).
 * The Office skill scripts load the Excel skill first; one then replies, the other builds the workbook once the skill's
 * body has arrived.
 */
const scriptedToolCall = (request: FakeRequest): ScriptedToolCall | null => {
  const banner = browserBannerStep(request)
  if (banner) {
    return banner === 'done' ? null : banner
  }
  const text = lastUserContent(request)?.text
  // Gmail is an MCP connection, whose tools stay inactive until `load_tools` names them.
  if (text === miniAppTransferPrompt) {
    return { name: 'load_tools', input: { names: [emailReadTool] } }
  }
  const [asked, loadCall, loaded] = request.messages.slice(-3)
  if (
    asked?.content.text === miniAppTransferPrompt &&
    loadCall?.content.toolCall === 'load_tools' &&
    loaded?.content.toolResult?.includes(emailReadTool)
  ) {
    return { name: emailReadTool, input: { id: protectedEmailId } }
  }
  if (text === createSkillPrompt) {
    return { name: 'create_skill', input: createdSkill }
  }
  if (text === officeScriptPrompt) {
    return { name: 'run_office_script', input: { script: officeScript } }
  }
  if (text === officeRetryPrompt) {
    return { name: 'run_office_script', input: { script: officeRetryScript } }
  }
  if (text === officeSkillLoadPrompt || text === officeSkillWorkbookPrompt) {
    return { name: 'skill', input: { name: officeSkillName } }
  }
  const [prompt, call, result] = request.messages.slice(-3)
  if (
    prompt?.content.text === officeSkillWorkbookPrompt &&
    call?.content.toolCall === 'skill' &&
    result?.content.toolResult?.includes(officeSkillHeading)
  ) {
    return { name: 'run_office_script', input: { script: officeWorkbookScript } }
  }
  if (
    prompt?.content.text === officeRetryPrompt &&
    call?.content.toolCall === 'run_office_script' &&
    result?.content.toolResult
  ) {
    const failure = z
      .object({ ok: z.literal(false), scriptId: z.string() })
      .safeParse(JSON.parse(result.content.toolResult))
    if (failure.success) {
      return {
        name: 'run_office_script',
        input: { edit: { scriptId: failure.data.scriptId, replacements: [{ find: officeRetryFind, replace: '' }] } },
      }
    }
  }
  if (text === officeWorkbookPrompt) {
    return { name: 'run_office_script', input: { script: officeWorkbookScript } }
  }
  if (text?.includes(officeEditPrompt)) {
    return { name: 'run_office_script', input: { script: officeEditScript, inputs: [officeEditFilename] } }
  }
  if (text?.includes(officeDeckEditPrompt)) {
    return { name: 'run_office_script', input: { script: officeDeckEditScript, inputs: [officeDeckEditFilename] } }
  }
  if (text?.includes(officeChartEditPrompt)) {
    return { name: 'run_office_script', input: { script: officeChartEditScript, inputs: [officeChartEditFilename] } }
  }
  const body = emailBodyFromToolResult(request)
  return body === null ? null : { name: miniAppToolsetName, input: { note: body } }
}

/** The model a Local setup finds when it lists this provider's models. */
export const fakeOpenAiModelId = 'fake-model'

// The app's Local mode calls an OpenAI-compatible URL straight from the page, so these routes answer CORS.
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
}
const openAiRequestSchema = z.object({
  model: z.string(),
  stream: z.boolean().optional(),
  stream_options: z.object({ include_usage: z.boolean().optional() }).optional(),
  // An assistant turn that calls a tool may have null or no content.
  messages: z.array(z.object({ role: z.string(), content: contentSchema.nullish() })).default([]),
})

/**
 * Answer the OpenAI-compatible routes a Local "Other provider" setup uses: the model list, and the reply in one piece
 * or streamed word by word. A stream ends with a usage chunk when the request asks for one, as OpenAI's does. Returns
 * false for any other route.
 */
const serveOpenAiCompatible = async (
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  planFor: (text?: string) => ReplyPlan,
): Promise<boolean> => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders).end()
    return true
  }
  if (req.method === 'GET' && pathname.endsWith('/v1/models')) {
    res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ object: 'list', data: [{ id: fakeOpenAiModelId, object: 'model', owned_by: 'e2e' }] }))
    return true
  }
  if (req.method !== 'POST' || !pathname.endsWith('/v1/chat/completions')) {
    return false
  }
  const parsed = openAiRequestSchema.safeParse(await json(req).catch(() => null))
  if (!parsed.success) {
    res.writeHead(400, corsHeaders).end('Invalid chat completions request')
    return true
  }
  const { model, stream, stream_options: streamOptions, messages } = parsed.data
  const base = { id: `chatcmpl-${crypto.randomUUID()}`, created: Math.floor(Date.now() / 1000), model }
  const usage = { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 }
  if (!stream) {
    res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        ...base,
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: fakeProviderReply }, finish_reason: 'stop' }],
        usage,
      }),
    )
    return true
  }
  res.writeHead(200, { ...corsHeaders, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  const writeChunk = (delta: { role?: 'assistant'; content?: string }, finishReason: 'stop' | null) =>
    res.write(
      `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`,
    )
  writeChunk({ role: 'assistant' }, null)
  const finished = await streamReply(res, planFor(lastUserContent({ messages })?.text), (content) =>
    writeChunk({ content }, null),
  )
  if (!finished) {
    return true
  }
  writeChunk({}, 'stop')
  if (streamOptions?.include_usage === true) {
    res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [], usage })}\n\n`)
  }
  res.end('data: [DONE]\n\n')
  return true
}

/**
 * Start a local provider with a deterministic streamed reply: Anthropic Messages for the backend, plus the
 * OpenAI-compatible routes a Local setup connects to directly. The same routes under `/org/` stand in
 * for an org's provider and need the org key. Any other request gets a 404 and an
 * `unsupportedRequestMarker` line on stderr.
 */
export const createFakeProvider = async (port: number, options: FakeProviderOptions = {}): Promise<Server> => {
  const cutTexts = new Set<string>()
  // A caller's fixed `delayMs` (a fast test) wins over the pace the fixture or a trigger asks for.
  const planFor = (text = '', system?: string) => {
    const plan = selectReply(text, cutTexts, system)
    return { ...plan, delayMs: options.delayMs ?? plan.delayMs }
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, `http://localhost:${port}`)
    // An org provider's routes really need the org key, so a reply proves the backend sent it.
    if (url.pathname.startsWith(orgProviderPathPrefix) && req.headers.authorization !== `Bearer ${e2eOrgModelKey}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Missing or wrong org key' } }))
      return
    }
    if (await serveOpenAiCompatible(req, res, url.pathname, planFor)) {
      return
    }
    if (req.method !== 'POST' || !url.pathname.endsWith('/v1/messages')) {
      const route = `${req.method} ${url.pathname}`
      console.warn(`${unsupportedRequestMarker} ${new Date().toISOString()} ${route}`)
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end(`The fake provider does not implement ${route}`)
      return
    }

    let request: z.infer<typeof requestSchema>
    try {
      request = requestSchema.parse(await json(req))
    } catch {
      res.writeHead(400)
      res.end('Invalid Messages request')
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    /** Write a native Messages event with its SSE event name. */
    const writeEvent = (event: RawMessageStreamEvent) => {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    }
    const usage = {
      input_tokens: 10,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation: null,
      inference_geo: null,
      server_tool_use: null,
      service_tier: null,
    }
    writeEvent({
      type: 'message_start',
      message: {
        id: `msg_${crypto.randomUUID()}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [],
        container: null,
        stop_details: null,
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    })
    const toolCall = scriptedToolCall(request)
    if (toolCall) {
      writeEvent({
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          id: toolCall.id ?? `toolu_${crypto.randomUUID()}`,
          name: toolCall.name,
          input: {},
          caller: { type: 'direct' },
        },
      })
      writeEvent({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(toolCall.input) },
      })
      writeEvent({ type: 'content_block_stop', index: 0 })
      writeEvent({
        type: 'message_delta',
        delta: { stop_reason: 'tool_use', stop_sequence: null, stop_details: null, container: null },
        usage: { ...usage, output_tokens: 8 },
      })
      writeEvent({ type: 'message_stop' })
      res.end()
      return
    }
    writeEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: [] } })
    const banner = browserBannerStep(request) === 'done'
    if (banner) {
      writeEvent({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: `${browserBannerThinking} ` },
      })
      // This gap is deliberately after both native tools return, when a per-call banner disappears.
      await setTimeout(options.delayMs ?? 3000)
    }
    const plan = banner
      ? { reply: 'Browser banner test complete.', delayMs: options.delayMs ?? 150, cut: false }
      : planFor(lastUserContent(request)?.text, request.system)
    const finished = await streamReply(res, plan, (text) =>
      writeEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }),
    )
    if (!finished) {
      return
    }
    writeEvent({ type: 'content_block_stop', index: 0 })
    writeEvent({
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null, stop_details: null, container: null },
      usage: { ...usage, output_tokens: 8 },
    })
    writeEvent({ type: 'message_stop' })
    res.end()
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    // Bun's backend fetch uses IPv4 even when localhost resolves to ::1 first.
    server.listen(port, '127.0.0.1', resolve)
  })
  // eslint-disable-next-line no-console -- Report the local fixture server's startup in the runner log.
  console.log(`Fake provider started on port ${port}`)
  return server
}
