/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { sql } from 'drizzle-orm'
import { sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { derivePkSpec, exportedTableNames, importTableOrder } from './table-specs'

describe('derivePkSpec', () => {
  // Suppress drizzle's "no PK" warning in stderr; we expect the throw.
  const silenceConsoleWarn = (fn: () => void) => {
    const original = console.warn
    console.warn = () => undefined
    try {
      fn()
    } finally {
      console.warn = original
    }
  }

  it('throws when a table has no primary-key column', () => {
    const noPk = sqliteTable('no_pk', { a: text('a'), b: text('b') })
    silenceConsoleWarn(() => {
      expect(() => derivePkSpec('no_pk', noPk)).toThrow(/exactly one/)
    })
  })

  it('throws when a table has multiple primary-key columns', () => {
    const multiPk = sqliteTable('multi_pk', {
      a: text('a').primaryKey(),
      b: text('b').primaryKey(),
    })
    silenceConsoleWarn(() => {
      expect(() => derivePkSpec('multi_pk', multiPk)).toThrow(/exactly one/)
    })
  })

  it('recovers the JS field name even when it differs from the SQL column name', () => {
    const aliased = sqliteTable('aliased', {
      externalId: text('id').primaryKey(),
      payload: text('payload').default(sql`''`),
    })
    const spec = derivePkSpec('aliased', aliased)
    expect(spec.field).toBe('externalId')
    expect(spec.column).toBe(aliased.externalId)
  })
})

describe('importTableOrder', () => {
  it('puts provider connections first and every credential table last, never alphabetically', () => {
    const order = importTableOrder([
      'provider_connection_secrets',
      'models_secrets',
      'chat_threads',
      'provider_connections',
      'models',
    ])
    expect(order).toEqual([
      'provider_connections',
      'chat_threads',
      'models',
      'provider_connection_secrets',
      'models_secrets',
    ])
  })

  it('keeps every table', () => {
    expect(importTableOrder(exportedTableNames).sort()).toEqual([...exportedTableNames].sort())
  })
})
