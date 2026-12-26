/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Unit tests for {@link workspaceDirFor} — the per-thread workspace path that is
 * ALSO the coding-tool jail boundary. A threadId carrying `/` or `..` would move
 * that boundary and defeat per-thread isolation, so the function must reject any
 * non-UUID-shaped id loudly.
 */

import { describe, expect, it, spyOn } from 'bun:test'
import * as fsp from '@zenfs/core/promises'
import { BrowserExecutionEnv } from './browser-env/browser-execution-env.ts'
import type { CodingEnvironment } from './execution-environment.ts'
import {
  buildAppHarness,
  readAgentWorkspaceFile,
  readAgentWorkspaceHtml,
  removeAgentWorkspace,
  workspaceDirFor,
  writeAgentWorkspaceFiles,
} from './build-app-harness.ts'

describe('workspaceDirFor', () => {
  it('roots a UUID-shaped thread under /workspace', () => {
    expect(workspaceDirFor('3cc2bf39-afa2-44d1-a89b-a1ecec7bb067')).toBe(
      '/workspace/3cc2bf39-afa2-44d1-a89b-a1ecec7bb067',
    )
  })

  it('allows the dot/underscore/hyphen characters that may appear in ids', () => {
    expect(workspaceDirFor('a.b_c-D9')).toBe('/workspace/a.b_c-D9')
  })

  it.each([
    ['contains a slash', 'a/b'],
    ['is a parent-traversal segment', '..'],
    ['is the current-dir segment', '.'],
    ['embeds a traversal path', '../../etc'],
    ['contains a backslash-style separator attempt', 'a\\b'],
    ['contains whitespace', 'a b'],
    ['is empty', ''],
  ])('throws when the threadId %s', (_why, threadId) => {
    expect(() => workspaceDirFor(threadId)).toThrow(/unsafe threadId/)
  })
})

describe('readAgentWorkspaceFile', () => {
  it('reads the bytes of a file at a workspace-relative path', async () => {
    const threadId = crypto.randomUUID()
    await writeAgentWorkspaceFiles(threadId, [{ path: 'data/sales.json', content: '{"q1":10}' }])
    const read = await readAgentWorkspaceFile(threadId, 'data/sales.json', 9)
    expect(read.status === 'read' && new TextDecoder().decode(read.bytes)).toBe('{"q1":10}')
    await removeAgentWorkspace(threadId)
  })

  it('refuses a file over the size limit without reading it', async () => {
    const threadId = crypto.randomUUID()
    await writeAgentWorkspaceFiles(threadId, [{ path: 'big.txt', content: '0123456789' }])
    const read = spyOn(BrowserExecutionEnv.prototype, 'readBinaryFile')

    expect(await readAgentWorkspaceFile(threadId, 'big.txt', 9)).toEqual({ status: 'too-large' })
    expect(read).not.toHaveBeenCalled()
    read.mockRestore()
    await removeAgentWorkspace(threadId)
  })

  it('finds nothing for a missing file, a folder, or a path outside the workspace', async () => {
    const threadId = crypto.randomUUID()
    const otherThread = crypto.randomUUID()
    await writeAgentWorkspaceFiles(threadId, [{ path: 'data/a.txt', content: 'a' }])
    await writeAgentWorkspaceFiles(otherThread, [{ path: 'secret.txt', content: 'other chat' }])

    for (const path of [
      'missing.txt',
      'data',
      `../${otherThread}/secret.txt`,
      `${workspaceDirFor(otherThread)}/secret.txt`,
    ]) {
      expect(await readAgentWorkspaceFile(threadId, path, 1024)).toEqual({ status: 'missing' })
    }
    await removeAgentWorkspace(threadId)
    await removeAgentWorkspace(otherThread)
  })

  it('reads from a supplied environment instead of the browser workspace', async () => {
    const files = new Map([['report.csv', new TextEncoder().encode('a,b')]])
    const environment = {
      readBinaryFile: async (path: string) =>
        files.has(path)
          ? { ok: true as const, value: files.get(path)! }
          : { ok: false as const, error: new Error(path) },
    } as unknown as CodingEnvironment

    const read = await readAgentWorkspaceFile(crypto.randomUUID(), 'report.csv', 16, environment)
    expect(read.status === 'read' && new TextDecoder().decode(read.bytes)).toBe('a,b')
    expect(await readAgentWorkspaceFile(crypto.randomUUID(), 'report.csv', 2, environment)).toEqual({
      status: 'too-large',
    })
    expect(await readAgentWorkspaceFile(crypto.randomUUID(), 'gone.csv', 16, environment)).toEqual({
      status: 'missing',
    })
  })
})

describe('writeAgentWorkspaceFiles', () => {
  const readWorkspaceFile = (threadId: string, path: string) =>
    fsp.readFile(`${workspaceDirFor(threadId)}/${path}`, 'utf-8')

  it('writes files at workspace-relative paths, creating directories', async () => {
    const threadId = crypto.randomUUID()
    await writeAgentWorkspaceFiles(threadId, [{ path: 'attachments/a/data.tsv', content: 'x\ty\n1\t2' }])
    expect(await readWorkspaceFile(threadId, 'attachments/a/data.tsv')).toBe('x\ty\n1\t2')
    await removeAgentWorkspace(threadId)
  })

  it('restores attachments into the selected execution environment', async () => {
    const nativeThread = crypto.randomUUID()
    await writeAgentWorkspaceFiles(nativeThread, [])
    const cwd = workspaceDirFor(nativeThread)
    const env = new BrowserExecutionEnv({ cwd })
    const failures = await writeAgentWorkspaceFiles(
      'native/thread',
      [{ path: 'attachments/a.txt', content: 'native context' }],
      { env, cwd },
    )
    expect(failures).toEqual([])
    expect(await fsp.readFile(`${cwd}/attachments/a.txt`, 'utf-8')).toBe('native context')
    await removeAgentWorkspace(nativeThread)
  })

  it('preserves edited inputs when the environment restores files without overwriting', async () => {
    const threadId = crypto.randomUUID()
    await writeAgentWorkspaceFiles(threadId, [])
    const cwd = workspaceDirFor(threadId)
    const env = new BrowserExecutionEnv({ cwd })
    const restoreFile = spyOn(env, 'writeFile')
    const execution = {
      cwd,
      env: Object.assign(env, {
        restoreFile: async (path: string, content: string | Uint8Array) => {
          if (!(await env.readBinaryFile(path)).ok) {
            return env.writeFile(path, content)
          }
          return { ok: true as const, value: undefined }
        },
      }),
    }
    try {
      await writeAgentWorkspaceFiles(threadId, [{ path: 'input.txt', content: 'original' }], execution)
      await fsp.writeFile(`${cwd}/input.txt`, 'edited')
      await writeAgentWorkspaceFiles(threadId, [{ path: 'input.txt', content: 'original' }], execution)
      expect(restoreFile).toHaveBeenCalledTimes(1)
      expect(await readWorkspaceFile(threadId, 'input.txt')).toBe('edited')
    } finally {
      restoreFile.mockRestore()
      await removeAgentWorkspace(threadId)
    }
  })

  it('preserves project input edits and imports new files without weakening the jail', async () => {
    const id = crypto.randomUUID()
    try {
      await writeAgentWorkspaceFiles(id, [{ path: 'input.txt', content: 'original' }])
      const cwd = workspaceDirFor(id)
      const firstChat = new BrowserExecutionEnv({ cwd })
      const secondChat = new BrowserExecutionEnv({ cwd })
      expect((await firstChat.writeFile('input.txt', 'agent edits')).ok).toBe(true)
      const secondRead = await secondChat.readBinaryFile('input.txt')
      expect(secondRead.ok && new TextDecoder().decode(secondRead.value)).toBe('agent edits')
      const failures = await writeAgentWorkspaceFiles(
        id,
        [
          { path: 'input.txt', content: 'original' },
          { path: 'new.txt', content: 'new attachment' },
          { path: '../escape.txt', content: 'forbidden' },
        ],
        undefined,
        { preserveExisting: true },
      )
      expect(await readWorkspaceFile(id, 'input.txt')).toBe('agent edits')
      expect(await readWorkspaceFile(id, 'new.txt')).toBe('new attachment')
      expect(failures.map(({ path, error }) => ({ path, code: error.code }))).toEqual([
        { path: '../escape.txt', code: 'permission_denied' },
      ])
    } finally {
      await removeAgentWorkspace(id)
    }
  })

  it('overwrites a same-size edit with the original content', async () => {
    const threadId = crypto.randomUUID()
    await writeAgentWorkspaceFiles(threadId, [{ path: 'a.txt', content: '100' }])
    await fsp.writeFile(`${workspaceDirFor(threadId)}/a.txt`, '900')
    await writeAgentWorkspaceFiles(threadId, [{ path: 'a.txt', content: '100' }])
    expect(await readWorkspaceFile(threadId, 'a.txt')).toBe('100')
    await removeAgentWorkspace(threadId)
  })

  it('reports a path that escapes the workspace instead of writing it', async () => {
    const threadId = crypto.randomUUID()
    const failures = await writeAgentWorkspaceFiles(threadId, [{ path: '../escape.txt', content: 'x' }])
    expect(failures.map(({ path, error }) => ({ path, code: error.code }))).toEqual([
      { path: '../escape.txt', code: 'permission_denied' },
    ])
    await removeAgentWorkspace(threadId)
  })

  it('writes the remaining files after one fails, returning only the failure', async () => {
    const threadId = crypto.randomUUID()
    // 'blocked' is a file, so writing under it fails.
    await writeAgentWorkspaceFiles(threadId, [{ path: 'blocked', content: 'file' }])
    const failures = await writeAgentWorkspaceFiles(threadId, [
      { path: 'blocked/inner.txt', content: 'x' },
      { path: 'ok.txt', content: 'fine' },
    ])
    expect(failures.map(({ path }) => path)).toEqual(['blocked/inner.txt'])
    expect(await readWorkspaceFile(threadId, 'ok.txt')).toBe('fine')
    await removeAgentWorkspace(threadId)
  })
})

describe('buildAppHarness confidential model', () => {
  it('runs a confidential model turn to its terminal message', async () => {
    const fetch = async (): Promise<Response> =>
      new Response(
        [
          'data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"glm-5-2","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":null}]}',
          'data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"glm-5-2","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":1,"total_tokens":5}}',
          'data: [DONE]',
          '',
        ].join('\n\n'),
        { headers: { 'content-type': 'text/event-stream' } },
      )
    const harness = await buildAppHarness({
      model: {
        kind: 'confidential',
        providerId: 'thunderbolt',
        modelId: 'glm-5-2',
        vendor: 'zhipu',
        baseURL: 'https://cloud.example/v1/tinfoil',
        apiKey: 'placeholder',
        fetch,
        reasoning: true,
        contextWindow: 131_072,
        supportsImages: false,
      },
      systemPrompt: 'Answer briefly.',
      thinkingLevel: 'high',
      threadId: crypto.randomUUID(),
    })

    expect((await harness.prompt('hello')).stopReason).toBe('stop')
  })
})

describe('readAgentWorkspaceHtml', () => {
  it('reads a saved HTML page while preserving the sandbox jail', async () => {
    const id = crypto.randomUUID()
    try {
      await writeAgentWorkspaceFiles(id, [{ path: 'page.html', content: '<h1>Preview</h1>' }])
      expect(await readAgentWorkspaceHtml(id, 'page.html')).toBe('<h1>Preview</h1>')
      await expect(readAgentWorkspaceHtml(id, '../other/page.html')).rejects.toThrow()
      await expect(readAgentWorkspaceHtml(id, 'page.txt')).rejects.toThrow('.html')
    } finally {
      await removeAgentWorkspace(id)
    }
  })

  it('rejects oversized HTML and forwards native environment cancellation', async () => {
    const id = crypto.randomUUID()
    try {
      await writeAgentWorkspaceFiles(id, [{ path: 'huge.html', content: 'x'.repeat(2 * 1024 * 1024 + 1) }])
      const env = new BrowserExecutionEnv({ cwd: workspaceDirFor(id) })
      await expect(readAgentWorkspaceHtml('unused', 'huge.html', { env, cwd: workspaceDirFor(id) })).rejects.toThrow(
        '2 MiB',
      )
      await expect(readAgentWorkspaceHtml(id, 'huge.html', undefined, AbortSignal.abort())).rejects.toThrow()
    } finally {
      await removeAgentWorkspace(id)
    }
  })
})
