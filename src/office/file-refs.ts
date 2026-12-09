/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The attachment ids a stored message's parts point to, read from untrusted rows: a backup's messages may be
 * anything. Unlike `thread-files.ts`, this module holds no database import, so the export and import code can use it.
 */

import { isAttachmentPart } from '@/lib/attachments'
import { isRecord } from '@/lib/utils'
import type { UIMessage } from 'ai'
import { isOfficeScriptPart, officeScriptFiles, renameOfficeFileIds } from './office-script-tool'

type MessagePart = UIMessage['parts'][number]

/** The shape of the ids the attachment store hands out: lowercase uuids. */
const fileIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const isFileId = (value: unknown): value is string => typeof value === 'string' && fileIdPattern.test(value)

/** A record with a string `type` is as much as the part guards below read. */
const asPart = (value: unknown): MessagePart | null =>
  isRecord(value) && typeof value.type === 'string' ? (value as MessagePart) : null

const partFileIds = (part: MessagePart): string[] => {
  if (isAttachmentPart(part)) {
    const data: unknown = part.data
    return isRecord(data) && isFileId(data.localFileId) ? [data.localFileId] : []
  }
  if (isOfficeScriptPart(part)) {
    return (officeScriptFiles(part) ?? []).map(({ id }) => id).filter(isFileId)
  }
  return []
}

/**
 * The attachment ids a message's parts refer to, once each: the user's attachments and the files the office tool
 * made. Anything that isn't an array of parts gives none, and ids that aren't uuid-shaped are dropped.
 */
export const partsFileIds = (parts: unknown): string[] => {
  if (!Array.isArray(parts)) {
    return []
  }
  const ids = parts.flatMap((value) => {
    const part = asPart(value)
    return part ? partFileIds(part) : []
  })
  return [...new Set(ids)]
}

/** The parts with every attachment id renamed by `rename`; anything else is left as it was. */
export const renameFileRefs = (parts: unknown, rename: (id: string) => string): unknown => {
  if (!Array.isArray(parts)) {
    return parts
  }
  return parts.map((value) => {
    const part = asPart(value)
    if (part && isAttachmentPart(part)) {
      const data: unknown = part.data
      return isRecord(data) && typeof data.localFileId === 'string'
        ? { ...part, data: { ...data, localFileId: rename(data.localFileId) } }
        : part
    }
    return part && isOfficeScriptPart(part) ? renameOfficeFileIds(part, rename) : value
  })
}
