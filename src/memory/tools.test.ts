/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { applySchema } from '@/db/apply-schema'
import { BunSQLiteDatabase } from '@/db/bun-sqlite-database'
import { chatThreadsTable } from '@/db/tables'
import { getMemoryDocument, saveMemoryDocument } from '@/dal/memories'
import { updateSettings } from '@/dal/settings'
import { invalidateIdentityLifetime } from '@/lib/identity-lifetime'
import { toPiAgentTools } from '@shared/agent-core/mcp-tools'
import { createMemoryTools } from './tools'
import { getMemoryRevision } from './revision'
import { memoryRewriteRefusal, memorySaveRefusal } from './instructions'
import { maxMemoryBytes, maxMemoryReadResultBytes, memoryByteLength, memoryRewriteRetention } from './limits'

const replacement = async (content: string, before = '') => ({
  content,
  expectedRevision: await getMemoryRevision(before),
})

describe('memory document tools', () => {
  let database: BunSQLiteDatabase
  const options = { toolCallId: 'test', messages: [] }
  const tools = (currentThreadId = 'public') => createMemoryTools({ db: database.db, currentThreadId })

  const retryAfterSizeRefusal = async (before: string) => {
    await saveMemoryDocument(database.db, before, { expectedContent: '' })
    const toolset = tools()
    const expectedRevision = await getMemoryRevision(before)
    const save = (content: string) => toolset.save_memory.execute!({ content, expectedRevision }, options)
    await expect(save('x'.repeat(maxMemoryBytes + 1))).rejects.toThrow(memorySaveRefusal)
    return save
  }

  beforeEach(async () => {
    invalidateIdentityLifetime()
    database = new BunSQLiteDatabase()
    await database.initialize(':memory:')
    await applySchema(database.db)
    await database.db.insert(chatThreadsTable).values([
      { id: 'public', isEncrypted: 0 },
      { id: 'private', isEncrypted: 1 },
    ])
    await updateSettings(database.db, { memory_enabled: true })
  })
  afterEach(async () => database.close())

  it('revokes old built-in reads, writes, and model output after selecting an external provider', async () => {
    const toolset = tools()
    await saveMemoryDocument(database.db, 'Built-in fact.', { expectedContent: '' })
    const output = { content: 'Built-in fact.', revision: await getMemoryRevision('Built-in fact.') }
    expect(await toolset.read_memory.execute!({}, options)).toEqual(output)
    await updateSettings(database.db, { memory_provider: 'external-connection' })
    await expect(toolset.read_memory.execute!({}, options)).rejects.toThrow('unavailable')
    await expect(
      toolset.save_memory.execute!(await replacement('Overwrite.', 'Built-in fact.'), options),
    ).rejects.toThrow('unavailable')
    await expect(toolset.read_memory.toModelOutput!({ toolCallId: 'late', input: {}, output })).rejects.toThrow(
      'unavailable',
    )
    expect(await getMemoryDocument(database.db)).toEqual({ content: 'Built-in fact.' })
    // Settings editing is independent of which provider the agent is allowed to use.
    await saveMemoryDocument(database.db, 'User edit.', { expectedContent: 'Built-in fact.' })
    expect(await getMemoryDocument(database.db)).toEqual({ content: 'User edit.' })
  })

  it('reads and replaces the complete document with an opaque revision', async () => {
    const toolset = tools()
    expect(await toolset.read_memory.execute!({}, options)).toEqual({
      content: '',
      revision: await getMemoryRevision(''),
    })
    const content = '# Preferences\n\nTypeScript examples.\nConcise answers.\n'
    expect(await toolset.save_memory.execute!(await replacement(content), options)).toEqual({ status: 'saved' })
    expect(await toolset.read_memory.execute!({}, options)).toEqual({
      content,
      revision: await getMemoryRevision(content),
    })
  })

  it('rejects stale revisions instead of dropping unrelated details', async () => {
    const toolset = tools()
    await toolset.save_memory.execute!(await replacement('Prefers TypeScript.'), options)
    await saveMemoryDocument(database.db, 'Prefers TypeScript. Lives in Boston.', {
      expectedContent: 'Prefers TypeScript.',
    })
    await expect(
      toolset.save_memory.execute!(await replacement('Prefers Python.', 'Prefers TypeScript.'), options),
    ).rejects.toThrow('changed while you were editing')
    expect((await getMemoryDocument(database.db)).content).toBe('Prefers TypeScript. Lives in Boston.')
  })

  it('supports selective forgetting and clearing without a second mutation API', async () => {
    const toolset = tools()
    const before = 'Lives in Boston.\nPrefers TypeScript.'
    await toolset.save_memory.execute!(await replacement(before), options)
    await toolset.save_memory.execute!(await replacement('Prefers TypeScript.', before), options)
    expect((await getMemoryDocument(database.db)).content).toBe('Prefers TypeScript.')
    expect(await toolset.save_memory.execute!(await replacement('', 'Prefers TypeScript.'), options)).toEqual({
      status: 'cleared',
    })
    expect(await getMemoryDocument(database.db)).toEqual({ content: '' })
  })

  it('revokes existing toolsets immediately when memory is disabled', async () => {
    const toolset = tools()
    await saveMemoryDocument(database.db, 'Existing.', { expectedContent: '' })
    await updateSettings(database.db, { memory_enabled: false })
    await expect(toolset.read_memory.execute!({}, options)).rejects.toThrow('disabled')
    await expect(toolset.save_memory.execute!(await replacement('Replacement.', 'Existing.'), options)).rejects.toThrow(
      'disabled',
    )
    expect((await getMemoryDocument(database.db)).content).toBe('Existing.')
  })

  it('denies all memory access in missing and deleted chats, including already-created tools', async () => {
    await saveMemoryDocument(database.db, 'Personal detail.', { expectedContent: '' })
    const legacyTools = tools('private')
    await expect(legacyTools.read_memory.execute!({}, options)).resolves.toMatchObject({ content: 'Personal detail.' })
    await legacyTools.save_memory.execute!(await replacement('Updated detail.', 'Personal detail.'), options)
    expect((await getMemoryDocument(database.db)).content).toBe('Updated detail.')
    for (const id of ['missing', '']) {
      await expect(tools(id).read_memory.execute!({}, options)).rejects.toThrow('unavailable')
      await expect(tools(id).save_memory.execute!(await replacement('', 'Personal detail.'), options)).rejects.toThrow(
        'unavailable',
      )
    }
    const toolset = tools()
    await database.db.update(chatThreadsTable).set({ deletedAt: '2026-11-12' }).where(eq(chatThreadsTable.id, 'public'))
    await expect(toolset.read_memory.execute!({}, options)).rejects.toThrow('unavailable')
    await expect(
      toolset.save_memory.execute!(await replacement('Forbidden.', 'Personal detail.'), options),
    ).rejects.toThrow('unavailable')
  })

  it('returns the full save refusal to Pi and accepts a smaller retry at the original revision', async () => {
    const before = 'Café café. Tea or milk, sugar on request. Bring glass mugs.'
    await saveMemoryDocument(database.db, before, { expectedContent: '' })
    const toolset = tools()
    const snapshot = { content: before, revision: await getMemoryRevision(before) }
    expect(await toolset.read_memory.execute!({}, options)).toEqual(snapshot)
    const [save] = await toPiAgentTools({ save_memory: toolset.save_memory })
    const signal = new AbortController().signal
    const saveText = (content: string) => save.execute('save', { content, expectedRevision: snapshot.revision }, signal)
    for (const oversized of ['x'.repeat(maxMemoryBytes + 1), '<'.repeat(maxMemoryBytes)]) {
      await expect(saveText(oversized)).rejects.toEqual(new Error(memorySaveRefusal))
      expect(await toolset.read_memory.execute!({}, options)).toEqual(snapshot)
    }
    for (const destructive of ['Tea.', '']) {
      await expect(saveText(destructive)).rejects.toEqual(new Error(memoryRewriteRefusal))
      expect(await toolset.read_memory.execute!({}, options)).toEqual(snapshot)
    }
    const shorter = 'CAFE\u0301. Tea.'
    await saveText(shorter)
    expect(await getMemoryDocument(database.db)).toEqual({ content: shorter })
  })

  it.each([
    ['Japanese', '好きな飲み物は緑茶です。週末は京都に行きます。', '緑茶が好き。週末は京都へ。', '犬と散歩する。'],
    ['Chinese', '我喜欢喝绿茶，周末常去上海。', '爱喝绿茶，周末去上海。', '学习吉他。'],
    ['Korean', '거주지는 서울. 직업은 의사.', '거주 서울. 직업 의사.', ''],
    ['short Korean words', '거주 서울. 직업 의사.', '서울 의사.', ''],
    ['Hindi vowel marks', 'मेरा नाम राहुल है', 'नाम राहुल', 'चाय पसंद है'],
    ['a mixed-script label', 'メモ：I use Go at GE in LA.', 'I use Go at GE in LA.', '旅行だけ。'],
    ['a Chinese name', 'My cat is 小白. We go at 9 or 10 am.', 'Cat Xiaobai. Go at 9 or 10 am.', 'New fact.'],
    ['a short code', 'AB-12', 'Keep AB-12.', 'AB-99'],
    ['a code with a shared prefix', 'ABC-123', 'Keep ABC-123.', 'ABC-999'],
    ['a code with Thai digits', 'ABC-๑๒', 'Keep ABC-๑๒.', 'ABC-๓๔'],
    ['numbers', '12 3456', '3456', ''],
    ['only emoji', '🐈🐕', '🐈🐕 Likes tea.', ''],
  ])('checks guarded rewrites of %s', async (_description, before, compact, destructive) => {
    const save = await retryAfterSizeRefusal(before)
    await expect(save(destructive)).rejects.toThrow(memoryRewriteRefusal)
    expect(await getMemoryDocument(database.db)).toEqual({ content: before })
    await expect(save(compact)).resolves.toEqual({ status: 'saved' })
    expect(await getMemoryDocument(database.db)).toEqual({ content: compact })
  })

  it('rejects a mixed-language rewrite that keeps only the label and short English words', async () => {
    const note = 'メモ：I do QA at Acme in Boston. Archive the results under QA-'
    const count = Math.floor(maxMemoryBytes / memoryByteLength(`${note}000\n`))
    const before = Array.from({ length: count }, (_, index) => note + String(index).padStart(3, '0')).join('\n')
    const save = await retryAfterSizeRefusal(before)
    await expect(save('メモ：I am.')).rejects.toThrow(memoryRewriteRefusal)
    expect(await getMemoryDocument(database.db)).toEqual({ content: before })
  })

  it('compares whole Chinese runs when the browser lacks a word segmenter', () => {
    expect(memoryRewriteRetention('我喜欢喝绿茶，周末常去上海。', '爱喝绿茶，周末去上海。', () => null)).toBe(0)
  })

  it('checks the stored revision before comparing a retry and accepts a compact rewrite of the latest text', async () => {
    const toolset = tools()
    const before = 'Give directions in miles.'
    await saveMemoryDocument(database.db, before, { expectedContent: '' })
    const save = async (content: string, source: string) =>
      toolset.save_memory.execute!(await replacement(content, source), options)
    await expect(save('x'.repeat(maxMemoryBytes + 1), before)).rejects.toThrow(memorySaveRefusal)
    const edited = 'Lieblingsstraße: Große Straße.'
    await saveMemoryDocument(database.db, edited, { expectedContent: before })
    await expect(save('Directions in miles.', before)).rejects.toThrow('changed while you were editing')
    await expect(save('GROSSE STRASSE', edited)).resolves.toEqual({ status: 'saved' })
  })

  it('rejects reads of documents larger than the raw limit', async () => {
    await updateSettings(database.db, { memory_content: 'x'.repeat(maxMemoryBytes + 1) })
    await expect(tools().read_memory.execute!({}, options)).rejects.toThrow('6 KiB')
  })

  it('honors tool cancellation and invalidates reads and writes after an account change', async () => {
    const toolset = tools()
    const cancelled = { ...options, abortSignal: AbortSignal.abort() }
    await expect(toolset.read_memory.execute!({}, cancelled)).rejects.toThrow()
    await expect(toolset.save_memory.execute!(await replacement('Cancelled.'), cancelled)).rejects.toThrow()
    invalidateIdentityLifetime()
    await expect(toolset.read_memory.execute!({}, options)).rejects.toThrow()
    await expect(toolset.save_memory.execute!(await replacement('Wrong identity.'), options)).rejects.toThrow()
    expect(await getMemoryDocument(database.db)).toEqual({ content: '' })
  })

  it('lets Pi callers save a document ending in a newline without echoing that whitespace', async () => {
    const before = '# Me\nPrefers Python.\n'
    await saveMemoryDocument(database.db, before, { expectedContent: '' })
    const piTools = await toPiAgentTools(tools())
    const read = piTools.find((tool) => tool.name === 'read_memory')!
    const save = piTools.find((tool) => tool.name === 'save_memory')!
    expect(save.parameters).toMatchObject({ type: 'object', required: ['content', 'expectedRevision'] })
    expect(save.description).toContain('Remove the superseded value completely')
    expect(save.description).toContain('do not retain a change history with "previously", "used to", or "changed from"')
    const signal = new AbortController().signal
    const current = await read.execute('read', {}, signal)
    const block = current.content[0]
    if (block.type !== 'text') {
      throw new Error('Expected a memory document')
    }
    const revision = block.text.match(/^revision: (m1-[a-f0-9]{64})/)?.[1]
    expect(revision).toBe(await getMemoryRevision(before))
    expect(block.text).toContain(`--- BEGIN MEMORY ${revision} ---\n${before}\n--- END MEMORY ${revision} ---`)
    await save.execute('save', { content: '# Me\nPrefers Rust.\n', expectedRevision: revision }, signal)
    expect(await getMemoryDocument(database.db)).toEqual({ content: '# Me\nPrefers Rust.\n' })
  })

  it('counts metadata and raw control characters in per-result and repeated-read budgets', async () => {
    const content = '\u0000'.repeat(maxMemoryBytes)
    // Saving refuses text this escape-heavy, but a document stored before that check must stay readable.
    await updateSettings(database.db, { memory_content: content })
    const piTools = await toPiAgentTools(tools())
    const read = piTools.find((tool) => tool.name === 'read_memory')!
    const signal = new AbortController().signal
    for (const id of ['one', 'two', 'three']) {
      const result = await read.execute(id, {}, signal)
      const block = result.content[0]
      if (block.type !== 'text') {
        throw new Error('Expected a memory document')
      }
      expect(block.text).toContain(content)
      expect(memoryByteLength(block.text)).toBeLessThanOrEqual(maxMemoryReadResultBytes)
      expect(memoryByteLength(block.text)).toBeGreaterThan(maxMemoryBytes)
    }
    await expect(read.execute('four', {}, signal)).rejects.toThrow('read budget exhausted')
  })

  it('also bounds calls over empty documents and checks deletion before model conversion', async () => {
    const toolset = tools()
    for (let index = 0; index < 12; index += 1) {
      await toolset.read_memory.execute!({}, options)
    }
    await expect(toolset.read_memory.execute!({}, options)).rejects.toThrow('tool budget exhausted')
    await database.db.update(chatThreadsTable).set({ deletedAt: '2026-11-12' }).where(eq(chatThreadsTable.id, 'public'))
    await expect(
      toolset.read_memory.toModelOutput!({
        toolCallId: 'test',
        input: {},
        output: { content: 'Old snapshot.', revision: await getMemoryRevision('Old snapshot.') },
      }),
    ).rejects.toThrow('unavailable')
  })
})
