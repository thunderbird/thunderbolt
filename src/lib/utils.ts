/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ChatMessage } from '@/types'
import type { UIMessage } from 'ai'
import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'
import {
  type CamelCasedProperties,
  type CamelCasedPropertiesDeep,
  type SnakeCasedProperties,
  type SnakeCasedPropertiesDeep,
} from 'type-fest'

export const cn = (...inputs: ClassValue[]) => {
  return twMerge(clsx(inputs))
}

export { isRecord } from '@shared/lib/is-record'
export { clearNullableColumns, convertUIMessageToDbChatMessage, nowIso } from '../../shared/sync/dal/utils'

/**
 * Recover the creation time embedded in a UUIDv7.
 *
 * v7 puts a 48-bit big-endian millisecond timestamp in the first 12 hex digits
 * (`xxxxxxxx-xxxx-7...`). Reading only the first 8 digits and scaling by 1000 —
 * as this did before — treats the top 32 bits as seconds and lands in 1970.
 */
export const uuidv7ToDate = (uuid: string): Date => new Date(parseInt(uuid.replace(/-/g, '').slice(0, 12), 16))

export const convertDbChatMessageToUIMessage = (message: ChatMessage): UIMessage => {
  return {
    id: message.id,
    parts: message.parts ?? [],
    role: message.role,
    metadata: message.metadata ?? {},
  }
}

export const snakeCased = (str: string): string => {
  return str.replace(/([A-Z])/g, (match) => `_${match.toLowerCase()}`)
}

export const snakeCasedProperties = <T extends Record<string, any>>(obj: T): SnakeCasedProperties<T> => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return obj as any
  }

  const result: Record<string, any> = {}

  for (const key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      const snakeKey = snakeCased(key)
      const value = obj[key]

      // Recursively convert nested objects
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        result[snakeKey] = snakeCasedProperties(value)
      } else if (Array.isArray(value)) {
        // Handle arrays by mapping each item
        result[snakeKey] = value.map((item: any) =>
          typeof item === 'object' && item !== null ? snakeCasedProperties(item) : item,
        )
      } else {
        result[snakeKey] = value
      }
    }
  }

  return result as SnakeCasedProperties<T>
}

export const snakeCasedPropertiesDeep = <T extends Record<string, any>>(obj: T): SnakeCasedPropertiesDeep<T> => {
  if (!obj || typeof obj !== 'object') {
    return obj as any
  }

  if (Array.isArray(obj)) {
    return obj.map((item) => snakeCasedPropertiesDeep(item)) as any
  }

  const result: Record<string, any> = {}

  for (const key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      const snakeKey = snakeCased(key)
      const value = obj[key]

      result[snakeKey] = snakeCasedPropertiesDeep(value)
    }
  }

  return result as SnakeCasedPropertiesDeep<T>
}

export const camelCased = (str: string): string => {
  return str.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase())
}

export const camelCasedProperties = <T extends Record<string, any>>(obj: T): CamelCasedProperties<T> => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return obj as any
  }

  const result: Record<string, any> = {}

  for (const key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      const camelKey = camelCased(key)
      const value = obj[key]

      // Recursively convert nested objects
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        result[camelKey] = camelCasedProperties(value)
      } else if (Array.isArray(value)) {
        // Handle arrays by mapping each item
        result[camelKey] = value.map((item: any) =>
          typeof item === 'object' && item !== null ? camelCasedProperties(item) : item,
        )
      } else {
        result[camelKey] = value
      }
    }
  }

  return result as CamelCasedProperties<T>
}

export const camelCasedPropertiesDeep = <T extends Record<string, any>>(obj: T): CamelCasedPropertiesDeep<T> => {
  if (!obj || typeof obj !== 'object') {
    return obj as any
  }

  if (Array.isArray(obj)) {
    return obj.map((item) => camelCasedPropertiesDeep(item)) as any
  }

  const result: Record<string, any> = {}

  for (const key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      const camelKey = camelCased(key)
      const value = obj[key]

      result[camelKey] = camelCasedPropertiesDeep(value)
    }
  }

  return result as CamelCasedPropertiesDeep<T>
}

/**
 * Split UI part types like "tool-read_file" into [type, name]
 */
export const splitPartType = (type: string): [string, string] => {
  const dashIndex = type.indexOf('-')
  if (dashIndex === -1) {
    return [type, 'unknown']
  }
  return [type.slice(0, dashIndex), type.slice(dashIndex + 1)]
}

// Re-exported from the shared package so backend, frontend, and the shared
// defaults module all fingerprint values identically. Stored `defaultHash`
// values in user databases depend on this being byte-for-byte stable across
// call sites — see `shared/lib/hash.ts` for the load-bearing contract.
export { hashValues } from '@shared/lib/hash'

/**
 * Format tool output as a string, handling both string and object outputs
 * @param output The output from a tool invocation
 * @returns String representation of the output
 */
export const formatToolOutput = (output: unknown): string => {
  if (typeof output === 'string') {
    return output
  }
  return JSON.stringify(output, null, 2)
}

/**
 * Computes the wall-clock duration covered by a set of potentially overlapping time intervals.
 * Uses interval union: sorts by start time, merges overlapping intervals, sums their lengths.
 * Returns the total in milliseconds.
 */
export const computeWallClockTime = (intervals: Array<{ start: number; end: number }>): number => {
  if (intervals.length === 0) {
    return 0
  }

  const sorted = [...intervals].sort((a, b) => a.start - b.start)
  let totalMs = 0
  let currentStart = sorted[0].start
  let currentEnd = sorted[0].end

  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].start <= currentEnd) {
      currentEnd = Math.max(currentEnd, sorted[i].end)
    } else {
      totalMs += currentEnd - currentStart
      currentStart = sorted[i].start
      currentEnd = sorted[i].end
    }
  }
  totalMs += currentEnd - currentStart

  return totalMs
}

/**
 * Check if a URL points to localhost
 */
export const isLocalhostUrl = (url: string | null): boolean => {
  if (!url) {
    return false
  }
  return url.startsWith('http://localhost')
}

/**
 * Validates email format using a practical regex pattern.
 * Checks for: local-part@domain.tld structure with basic character validation.
 */
export const isValidEmailFormat = (email: string): boolean => {
  const emailRegex =
    /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/
  return emailRegex.test(email)
}

/**
 * Maximum content length for LLM context (16K chars ≈ 4K tokens)
 * Used by fetch_content and OneDrive file retrieval
 */
export const llmContentCharLimit = 16_000

/**
 * Truncate text to prevent context overflow in LLM requests
 */
export const truncateText = (text: string, maxLength = 4000): string => {
  if (text.length <= maxLength) {
    return text
  }
  return text.substring(0, maxLength) + '...[truncated]'
}
