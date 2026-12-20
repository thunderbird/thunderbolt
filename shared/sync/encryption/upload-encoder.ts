/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { encryptedColumnsMap, type EncryptionCodec } from '../../e2ee-types'
import { modelConnectionMigrationMetadataPrefix, providerConnectionMigrationMetadata } from '../crud-metadata'

export type CrudOperation = {
  op: 'PUT' | 'PATCH' | 'DELETE'
  type: string
  id: string
  data?: Record<string, unknown>
  /** Create-only PUT — see `isCreateOnlyWrite`. */
  ifAbsent?: boolean
  /** Migration-only model link, conditional on an unset connection and the original provider. */
  ifProviderConnectionUnset?: { provider: string }
}

/**
 * Only string values are encryptable — configured columns holding non-string
 * values (null, numbers, …) are skipped explicitly. With the v1 `__enc:` prefix
 * idempotency net gone (THU-429, encode always encrypts), encode running exactly
 * once per CRUD op is the invariant; it is structurally guaranteed because
 * `codec.encode` is called solely from here, once per configured column.
 */
const isEncryptableValue = (value: unknown): value is string => typeof value === 'string'

/**
 * Encrypts encrypted columns in a CRUD operation before upload, binding
 * `{ table: operation.type, column, rowId: operation.id }` into AAD (THU-426).
 * The key_id is chosen inside the codec (the current primary DEK).
 * Returns the operation unchanged if the table has no encrypted columns or op is DELETE.
 */
export const encodeForUpload = async (operation: CrudOperation, codec: EncryptionCodec): Promise<CrudOperation> => {
  if (operation.op === 'DELETE' || !operation.data) {
    return operation
  }

  const columns = encryptedColumnsMap[operation.type]
  if (!columns) {
    return operation
  }

  const encodedData = { ...operation.data }
  await Promise.all(
    columns.map(async (col) => {
      const value = encodedData[col]
      if (!isEncryptableValue(value)) {
        return
      }
      encodedData[col] = await codec.encode(value, { table: operation.type, column: col, rowId: operation.id })
    }),
  )

  return { ...operation, data: encodedData }
}

/**
 * Whether a queued write may create a row but must never overwrite one: a PUT
 * uploaded before this device has ever seen the account's state (GH #1299), or
 * a provider migration insert explicitly marked when it was queued.
 *
 * Scoped to PUT because PowerSync emits PUT from INSERT and PATCH from UPDATE,
 * so a PUT is a row the device invented while a PATCH is a deliberate edit.
 *
 * Full rationale, the safety properties, and the known gaps:
 * docs/internals/architecture/powersync-account-devices.md — "Create-only writes".
 */
export const isCreateOnlyWrite = (
  op: 'PUT' | 'PATCH' | 'DELETE',
  hasSynced: boolean,
  source?: { table: string; metadata?: string },
): boolean =>
  op === 'PUT' &&
  (!hasSynced || (source?.table === 'provider_connections' && source.metadata === providerConnectionMigrationMetadata))

/** The fields of a PowerSync `CrudEntry` the upload path reads, so callers need not share its package copy. */
export type CrudEntryLike = {
  op: string
  table: string
  id: string
  opData?: Record<string, unknown>
  metadata?: string
}

/**
 * Converts a PowerSync CRUD transaction into the backend's upload operations,
 * encrypting encrypted columns and marking create-only writes.
 */
export const toUploadOperations = (
  crud: CrudEntryLike[],
  hasSynced: boolean,
  codec: EncryptionCodec,
): Promise<CrudOperation[]> =>
  Promise.all(
    crud.map((op) => {
      const opName = op.op.toUpperCase() as 'PUT' | 'PATCH' | 'DELETE'
      const migrationProvider =
        opName === 'PATCH' && op.table === 'models' && op.metadata?.startsWith(modelConnectionMigrationMetadataPrefix)
          ? op.metadata.slice(modelConnectionMigrationMetadataPrefix.length)
          : undefined
      return encodeForUpload(
        {
          op: opName,
          type: op.table,
          id: op.id,
          data: op.opData,
          // Migration metadata belongs to the queued operation, so retries remain
          // create-only even if this device completed a sync before uploading it.
          // Ordinary writes after first sync retain their existing semantics.
          //
          // Operational trap, kept here rather than in the doc: deploy the
          // backend before this client. Elysia drops body fields it does not
          // declare, so an older backend silently ignores the flag.
          ...(isCreateOnlyWrite(opName, hasSynced, op) && { ifAbsent: true }),
          ...(migrationProvider && { ifProviderConnectionUnset: { provider: migrationProvider } }),
        },
        codec,
      )
    }),
  )
