/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createSerialQueue } from '@/lib/serial-queue'
import type { AnyDrizzleDatabase, DatabaseInterface, InitialSyncOutcome } from './database-interface'

export type DatabaseType = 'bun-sqlite' | 'powersync'

type OpenOptions = { type: DatabaseType; path: string; cloudStorage?: boolean }

export class Database {
  #database: DatabaseInterface | null = null
  #initialized = false
  #enqueue = createSerialQueue()

  /**
   * Initialize the database connection.
   * This method is idempotent - it will only initialize once.
   * @param type - The database type to use: 'powersync' in the app, 'bun-sqlite' in tests
   * @param path - The path/filename for the database
   */
  public initialize(options: OpenOptions): Promise<AnyDrizzleDatabase> {
    return this.#enqueue(() => this.initializeNow(options))
  }

  private async initializeNow({ type, path, cloudStorage }: OpenOptions): Promise<AnyDrizzleDatabase> {
    if (this.#initialized && this.#database) {
      return this.#database.db
    }

    // A failed open/close can leave a partial resource. Retire it before retrying.
    if (this.#database) {
      await this.#database.close?.()
      this.#database = null
    }

    if (type === 'bun-sqlite') {
      const { BunSQLiteDatabase } = await import('./bun-sqlite-database')
      this.#database = new BunSQLiteDatabase()
    } else {
      const { PowerSyncDatabaseImpl } = await import('./powersync')
      this.#database = new PowerSyncDatabaseImpl(cloudStorage)
    }

    await this.#database.initialize(path)

    this.#initialized = true

    console.info(`Initialized ${type === 'bun-sqlite' ? 'Bun SQLite' : 'PowerSync'} database at ${path}`)

    return this.#database.db
  }

  /**
   * Get the Drizzle database instance.
   * Throws an error if not initialized.
   */
  public get db() {
    if (!this.#initialized || !this.#database) {
      throw new Error('Database not initialized. Call initialize() first.')
    }
    return this.#database.db
  }

  /**
   * Get the underlying database implementation.
   * Throws an error if not initialized.
   */
  public get database() {
    if (!this.#initialized || !this.#database) {
      throw new Error('Database not initialized. Call initialize() first.')
    }
    return this.#database
  }

  /**
   * Check if the database is initialized.
   */
  public get isInitialized(): boolean {
    return this.#initialized && this.#database !== null
  }

  /**
   * Close the database connection.
   */
  public close(): Promise<void> {
    return this.#enqueue(() => this.closeNow())
  }

  private async closeNow(): Promise<void> {
    this.#initialized = false
    await this.#database?.close?.()
    this.#database = null
  }

  /**
   * Wait for initial sync to complete (PowerSync only).
   * For other database types, this resolves immediately with `'disabled'`.
   */
  public async waitForInitialSync(): Promise<InitialSyncOutcome> {
    if (this.#database?.waitForInitialSync) {
      return await this.#database.waitForInitialSync()
    }
    return 'disabled'
  }
}

// --- Module-level instance management ---

let currentInstance: Database | null = null

/**
 * Register the Database owner before opening it so failed initialization can be reset.
 * Queries remain unavailable until initialization succeeds.
 */
export const setDatabase = (instance: Database): void => {
  currentInstance = instance
}

/**
 * Get the Drizzle database for queries.
 * Used by DAL functions and other non-React code.
 */
export const getDb = (): AnyDrizzleDatabase => {
  if (!currentInstance) {
    throw new Error('Database not registered. Call setDatabase() after initialization.')
  }
  return currentInstance.db
}

/**
 * Get the underlying DatabaseInterface implementation.
 * Used for PowerSync-specific operations.
 */
export const getDatabaseInstance = (): DatabaseInterface => {
  if (!currentInstance) {
    throw new Error('Database not registered. Call setDatabase() after initialization.')
  }
  return currentInstance.database
}

/**
 * Check if a database instance has been registered.
 * Useful for conditional logic in test wrappers.
 */
export const isDbRegistered = (): boolean => currentInstance !== null

/**
 * Get the current Database wrapper instance, or null if not registered.
 * Used by initialization code to skip re-initialization when a database is already set up.
 */
export const getCurrentDatabase = (): Database | null => currentInstance

/**
 * Reset the module-level database instance.
 * Closes the connection and clears the reference.
 */
export const resetDatabase = async (): Promise<void> => {
  const previous = currentInstance
  await previous?.close()
  if (currentInstance === previous) {
    currentInstance = null
  }
}
