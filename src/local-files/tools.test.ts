/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, mock } from 'bun:test'
import type { ComputerApprovalOutcome } from '@/computer-use/approval'
import type { LocalFileOperation } from './connection'
import { createLocalFileTools } from './tools'
import { buildLocalFilesPrompt } from '@/ai/prompts/local-files'

const grant = { generation: 42, root: '/Users/test/Desktop', chatThreadId: 'thread' }
const setup = () => {
  const approve = mock(
    async (
      _thread: string,
      _agent: string,
      _title: string,
      _rawInput: object,
      _signal?: AbortSignal,
    ): Promise<ComputerApprovalOutcome> => 'allowed',
  )
  const isCurrent = mock(() => true)
  const request = mock(
    async (_generation: number, _chatThreadId: string, operation: LocalFileOperation): Promise<unknown> => ({
      status: 'created',
      path: operation.path,
    }),
  )
  const tools = createLocalFileTools({ chatThreadId: 'thread', grant, approve, request, isCurrent })
  const execute = (name: string, input: unknown, abortSignal?: AbortSignal) =>
    tools[name]!.execute!(input, { toolCallId: 'call', messages: [], abortSignal })
  return { approve, request, isCurrent, execute, tools }
}
describe('local file tool permissions', () => {
  it('requires approval for each operation and supplies the exact path and payload', async () => {
    const { execute, approve, request } = setup()
    await execute('local_files_create_directory', { path: 'extension' })
    const input = { path: 'extension/manifest.json', content: '{}' }
    expect(await execute('local_files_create_file', input)).toEqual({ status: 'created', path: input.path })
    expect(approve).toHaveBeenCalledTimes(2)
    expect(request).toHaveBeenLastCalledWith(42, 'thread', { kind: 'create_file', ...input })
    expect(approve.mock.calls[1]?.[2]).toContain('/Users/test/Desktop/extension/manifest.json')
  })

  it('does not dispatch on refusal and blocks further operations for this turn', async () => {
    const { execute, approve, request } = setup()
    approve.mockResolvedValueOnce('declined')
    await execute('local_files_read', { path: 'a.txt' })
    await execute('local_files_create_directory', { path: 'extension' })
    expect(approve).toHaveBeenCalledTimes(1)
    expect(request).not.toHaveBeenCalled()
  })

  it('does not dispatch a busy prompt, but allows subsequent requests', async () => {
    const { execute, approve, request } = setup()
    approve.mockResolvedValueOnce('busy')
    await execute('local_files_list', { path: '' })
    expect(request).not.toHaveBeenCalled()
    await execute('local_files_list', { path: '' })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('rejects malformed paths before prompting', async () => {
    const { execute, approve, request } = setup()
    for (const path of ['/tmp/a', '../a', '.env', 'a//b', 'a/../b', 'a\\b']) {
      await execute('local_files_read', { path })
    }
    expect(approve).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
  })

  it('rechecks the grant and cancellation after approval', async () => {
    const { execute, approve, request, isCurrent } = setup()
    approve.mockImplementationOnce(async () => {
      isCurrent.mockReturnValue(false)
      return 'allowed'
    })
    await execute('local_files_read', { path: 'a.txt' })
    expect(request).not.toHaveBeenCalled()
    const next = setup()
    const controller = new AbortController()
    next.approve.mockImplementationOnce(async () => {
      controller.abort()
      return 'allowed'
    })
    await next.execute('local_files_create_file', { path: 'a.txt', content: 'test' }, controller.signal)
    expect(next.request).not.toHaveBeenCalled()
  })

  it('requires a separate approval for overwriting an existing file, including its revision', async () => {
    const { execute, approve, request } = setup()
    const input = { path: 'extension/manifest.json', content: '{"version":"2.0"}', expected_sha256: 'a'.repeat(64) }
    await execute('local_files_read', { path: input.path })
    await execute('local_files_overwrite_file', input)
    expect(approve).toHaveBeenCalledTimes(2)
    expect(approve.mock.calls[1]?.[2]).toContain('overwrite existing text file')
    expect(approve.mock.calls[1]?.[3]).toEqual({ kind: 'overwrite_file', ...input })
    expect(request).toHaveBeenLastCalledWith(42, 'thread', { kind: 'overwrite_file', ...input })
  })

  it('never exposes a different chat’s grant', () => {
    expect(createLocalFileTools({ chatThreadId: 'different', grant })).toEqual({})
  })

  it('advertises the tools only when available, independently from NOCA', () => {
    expect(buildLocalFilesPrompt([])).toBe('')
    expect(buildLocalFilesPrompt(Object.keys(setup().tools))).toContain('local_files_create_file')
  })
})
