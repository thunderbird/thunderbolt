/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { tool, type Tool } from 'ai'
import { z } from 'zod'
import { msg } from '@lingui/core/macro'
import { i18n } from '@/i18n'
import { requestLocalApproval } from '@/computer-use/approval'
import { isLocalFilesCurrent, requestLocalFiles, type LocalFileOperation, type LocalFilesGrant } from './connection'

const validPath = (path: string) =>
  path.length <= 4096 &&
  path
    .split('/')
    .every((part) => part.length > 0 && !part.startsWith('.') && !/[\\\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(part))
const filePath = z.string().refine(validPath).describe('Non-hidden relative path inside the selected folder')
const dirPath = z
  .string()
  .refine((path) => path === '' || validPath(path))
  .describe('Relative folder path; empty string means selected folder')

/** Explain the exact scoped file operation before asking for one-shot permission. */
const titleFor = (root: string, operation: LocalFileOperation) => {
  const target = operation.path ? root + '/' + operation.path : root
  switch (operation.kind) {
    case 'list':
      return i18n._(
        msg`Local files: list ${target}. File names may be sent to your selected AI model and stored in this chat.`,
      )
    case 'read':
      return i18n._(
        msg`Local files: read ${target}. File contents may be sent to your selected AI model and stored in this chat.`,
      )
    case 'create_directory':
      return i18n._(msg`Local files: create folder ${target}. Existing folders will not be changed.`)
    case 'create_file':
      return i18n._(msg`Local files: create text file ${target}. Existing files will not be overwritten.`)
    case 'overwrite_file':
      return i18n._(
        msg`Local files: overwrite existing text file ${target}. This replaces its current contents. The operation will stop if the file changed since it was read.`,
      )
  }
}

type Dependencies = {
  chatThreadId: string
  grant: LocalFilesGrant
  approve?: typeof requestLocalApproval
  request?: typeof requestLocalFiles
  isCurrent?: typeof isLocalFilesCurrent
}

/** Build tools only for a live chat with an explicit local folder grant. */
export const createLocalFileTools = ({
  chatThreadId,
  grant,
  approve = requestLocalApproval,
  request = requestLocalFiles,
  isCurrent = isLocalFilesCurrent,
}: Dependencies): Record<string, Tool> => {
  let refused = false
  let busy = false
  const run = async (operation: LocalFileOperation, signal?: AbortSignal) => {
    if (refused || signal?.aborted || !isCurrent(grant.generation, chatThreadId)) {
      return { status: 'not_run', message: 'Folder access stopped, changed or was declined. Do not retry this turn.' }
    }
    if (!(operation.kind === 'list' && operation.path === '') && !validPath(operation.path)) {
      return { status: 'not_run', message: 'Use a non-hidden relative path inside the selected folder.' }
    }
    if (busy) {
      return { status: 'not_run', message: 'Wait for the current file operation.' }
    }
    busy = true
    try {
      const outcome = await approve(chatThreadId, 'local-files', titleFor(grant.root, operation), operation, signal)
      if (outcome === 'busy') {
        return { status: 'not_run', message: 'Another permission prompt is open. Wait for it to finish.' }
      }
      if (outcome !== 'allowed' || signal?.aborted || !isCurrent(grant.generation, chatThreadId)) {
        refused = true
        return {
          status: 'not_run',
          message: 'File operation declined, stopped or folder access changed. Do not retry this turn.',
        }
      }
      const result = await request(grant.generation, chatThreadId, operation)
      if (signal?.aborted || !isCurrent(grant.generation, chatThreadId)) {
        return {
          status: 'unknown',
          message: 'File operation may have completed before cancellation. Do not retry this turn.',
        }
      }
      return result
    } catch (error) {
      return {
        status: 'error',
        message:
          typeof error === 'string' ? error : error instanceof Error ? error.message : 'Local file operation failed.',
      }
    } finally {
      busy = false
    }
  }
  if (grant.chatThreadId !== chatThreadId) {
    return {}
  }
  return {
    local_files_list: tool({
      description: 'List up to 200 visible entries in the user-selected local folder.',
      inputSchema: z.object({ path: dirPath }),
      execute: ({ path }, { abortSignal }) => run({ kind: 'list', path }, abortSignal),
    }),
    local_files_read: tool({
      description:
        'Read a regular UTF-8 local text file, up to 128 KiB, and return its SHA-256 revision for a later overwrite.',
      inputSchema: z.object({ path: filePath }),
      execute: ({ path }, { abortSignal }) => run({ kind: 'read', path }, abortSignal),
    }),
    local_files_create_directory: tool({
      description: 'Create one new folder inside the selected local folder. Parent must already exist.',
      inputSchema: z.object({ path: filePath }),
      execute: ({ path }, { abortSignal }) => run({ kind: 'create_directory', path }, abortSignal),
    }),
    local_files_overwrite_file: tool({
      description:
        'Replace an existing local UTF-8 text file in place. Read it first and pass the exact SHA-256 returned by local_files_read. Refuses stale revisions, missing files, and symbolic or hard links. Requires separate user approval.',
      inputSchema: z.object({
        path: filePath,
        content: z.string().max(131072),
        expected_sha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .describe('SHA-256 from the earlier read of this exact file'),
      }),
      execute: ({ path, content, expected_sha256 }, { abortSignal }) =>
        run({ kind: 'overwrite_file', path, content, expected_sha256 }, abortSignal),
    }),
    local_files_create_file: tool({
      description:
        'Create a new UTF-8 text file inside the selected local folder. Does not replace any existing file. Parent must already exist.',
      inputSchema: z.object({ path: filePath, content: z.string().max(131072) }),
      execute: ({ path, content }, { abortSignal }) => run({ kind: 'create_file', path, content }, abortSignal),
    }),
  }
}
