#!/usr/bin/env bun

/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Org Escrow Decrypt (THU-804 POC)
 *
 * Standalone operator recovery tool: given the offline escrow PRIVATE key,
 * recovers a user's Account Key from their `org_envelopes` row, unwraps the DEK
 * keyring, and decrypts one encrypted cell. Talks directly to Postgres — never
 * imports or boots the backend app.
 *
 * Only the recovered plaintext is written to stdout; all diagnostics go to
 * stderr, so callers (e.g. the e2e suite) can capture stdout cleanly.
 *
 * The two secrets — the escrow private key and the database URL — are NEVER
 * taken from argv (see `resolveSecret`). Each comes from an env var or a file.
 *
 * Usage:
 *   ORG_ESCROW_PRIVATE_KEY=<base64 private key> DATABASE_URL=postgresql://... \
 *     bun scripts/org-escrow-decrypt.ts \
 *       --user-id <id> --table <table> --column <column> --row-id <id>
 */

import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import postgres from 'postgres'
import {
  dekWrapAAD,
  encPrefix,
  encV2Prefix,
  encodeAAD,
  encryptedColumnsMap,
  legacyKeyId,
  mlkemCiphertextLength,
  mlkemSecretKeyLength,
  orgEnvelopeAAD,
  orgEnvelopeLength,
  orgEnvelopeVersion,
  orgEscrowKeyVersion,
  orgEscrowSealHkdfInfo,
  p256RawPublicKeyLength,
  type EncryptionContext,
  type KeyId,
  type WrappedKeyEntry,
} from '../shared/e2ee-types'

const ivLength = 12

/** A parsed org-escrow envelope: `[0x02][ephPub 65B][mlkemCiphertext 1088B][iv 12B][AES-GCM(AK) 48B]`. */
export type OrgEnvelope = {
  ephPubRaw: Uint8Array
  mlkemCiphertext: Uint8Array
  iv: Uint8Array
  sealed: Uint8Array
}

/** The operator's private escrow key: base64 `[0x02][ML-KEM-768 secret 2400B][P-256 PKCS8]`. */
export type OperatorPrivateKey = { ecdhPkcs8: Uint8Array; mlkemSecretKey: Uint8Array }

const base64ToBytes = (base64: string): Uint8Array => new Uint8Array(Buffer.from(base64, 'base64'))

/** Format a byte as `0x..` for error messages. */
const hexByte = (byte: number): string => `0x${byte.toString(16).padStart(2, '0')}`

/**
 * Parse and validate a base64 org-escrow envelope. Throws on a version or
 * length mismatch — a malformed envelope means the DB row was not written by a
 * Thunderbolt client.
 */
export const parseOrgEnvelope = (wrappedAkBase64: string): OrgEnvelope => {
  const envelope = base64ToBytes(wrappedAkBase64)
  if (envelope[0] !== orgEnvelopeVersion) {
    throw new Error(`Unsupported org envelope version: ${hexByte(envelope[0] ?? 0)}`)
  }
  if (envelope.length !== orgEnvelopeLength) {
    throw new Error(`Invalid org envelope: ${envelope.length} bytes, expected ${orgEnvelopeLength}`)
  }
  const mlkemStart = 1 + p256RawPublicKeyLength
  const ivStart = mlkemStart + mlkemCiphertextLength
  return {
    ephPubRaw: envelope.slice(1, mlkemStart),
    mlkemCiphertext: envelope.slice(mlkemStart, ivStart),
    iv: envelope.slice(ivStart, ivStart + ivLength),
    sealed: envelope.slice(ivStart + ivLength),
  }
}

/** Split the operator private key into its ML-KEM and P-256 halves. */
export const parseOperatorPrivateKey = (privateKeyBase64: string): OperatorPrivateKey => {
  const bytes = base64ToBytes(privateKeyBase64)
  if (bytes[0] !== orgEscrowKeyVersion || bytes.length <= 1 + mlkemSecretKeyLength) {
    throw new Error(
      'The operator private key is not a hybrid escrow key — use the private key printed by scripts/org-escrow-keygen.ts',
    )
  }
  return {
    mlkemSecretKey: bytes.slice(1, 1 + mlkemSecretKeyLength),
    ecdhPkcs8: bytes.slice(1 + mlkemSecretKeyLength),
  }
}

/** Import the P-256 half of the operator key (PKCS8) for ECDH; throws a descriptive error when it will not import. */
const importEcdhPrivateKey = async (pkcs8: Uint8Array): Promise<CryptoKey> => {
  try {
    return await crypto.subtle.importKey('pkcs8', pkcs8 as BufferSource, { name: 'ECDH', namedCurve: 'P-256' }, false, [
      'deriveBits',
    ])
  } catch (err) {
    throw new Error(
      'Failed to import the operator private key — expected the base64 key printed by scripts/org-escrow-keygen.ts',
      { cause: err },
    )
  }
}

/** The error every failed open reports: wrong key, wrong account or tampered row look the same by design. */
const mismatchError = (cause: unknown): Error =>
  new Error(
    'Failed to unwrap the Account Key — the private key does not match the escrow envelope ' +
      '(wrong operator key, a row moved from another account or tampered with, or the account rotated ' +
      'its AK while escrow was disabled)',
    { cause },
  )

/** ECDH between the envelope's ephemeral key and the operator's P-256 key; an invalid point throws `mismatchError`. */
const ecdhSharedSecret = async (ephPubRaw: Uint8Array, privateKey: CryptoKey): Promise<Uint8Array> => {
  try {
    const ephemeralPublicKey = await crypto.subtle.importKey(
      'raw',
      ephPubRaw as BufferSource,
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      [],
    )
    return new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: ephemeralPublicKey }, privateKey, 256))
  } catch (err) {
    throw mismatchError(err)
  }
}

/**
 * Derive the client's hybrid seal key: ECDH and ML-KEM shared secrets →
 * HKDF-SHA256(ikm = ssEcdh ‖ ssMlkem, salt = ephPub ‖ mlkemCiphertext,
 * info = orgEscrowSealHkdfInfo). `openSealedAk` then opens the AK with it.
 */
const deriveSealKey = async (
  envelope: OrgEnvelope,
  ecdhPrivateKey: CryptoKey,
  mlkemSecretKey: Uint8Array,
): Promise<CryptoKey> => {
  const ssEcdh = await ecdhSharedSecret(envelope.ephPubRaw, ecdhPrivateKey)
  const ssMlkem = ml_kem768.decapsulate(envelope.mlkemCiphertext, mlkemSecretKey)
  const ikm = new Uint8Array([...ssEcdh, ...ssMlkem])
  try {
    const hkdfKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey'])
    return await crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new Uint8Array([...envelope.ephPubRaw, ...envelope.mlkemCiphertext]),
        info: new TextEncoder().encode(orgEscrowSealHkdfInfo),
      },
      hkdfKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt'],
    )
  } finally {
    ssEcdh.fill(0)
    ssMlkem.fill(0)
    ikm.fill(0)
  }
}

/** AES-GCM open of the sealed AK with AAD `[0x02] ‖ userId`; a tag failure throws `mismatchError`. */
const openSealedAk = async (envelope: OrgEnvelope, sealKey: CryptoKey, userId: string): Promise<Uint8Array> => {
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: envelope.iv as BufferSource, additionalData: orgEnvelopeAAD(userId) as BufferSource },
      sealKey,
      envelope.sealed as BufferSource,
    )
    return new Uint8Array(plaintext)
  } catch (err) {
    throw mismatchError(err)
  }
}

/**
 * Recover the Account Key from a parsed envelope using the operator's offline
 * private key. The envelope opens only for the `userId` it was sealed to.
 */
export const unwrapEscrowedAK = async (
  envelope: OrgEnvelope,
  privateKeyBase64: string,
  userId: string,
): Promise<CryptoKey> => {
  const { ecdhPkcs8, mlkemSecretKey } = parseOperatorPrivateKey(privateKeyBase64)
  try {
    const sealKey = await deriveSealKey(envelope, await importEcdhPrivateKey(ecdhPkcs8), mlkemSecretKey)
    const rawAk = await openSealedAk(envelope, sealKey, userId)
    try {
      return await crypto.subtle.importKey('raw', rawAk as BufferSource, 'AES-GCM', false, ['unwrapKey'])
    } finally {
      rawAk.fill(0)
    }
  } finally {
    ecdhPkcs8.fill(0)
    mlkemSecretKey.fill(0)
  }
}

/**
 * Unwrap the full DEK keyring under the recovered AK. Each `wrapped_key` is
 * base64(`iv ‖ AES-GCM(DEK)`) with the row's key_id bound as AAD (`dekWrapAAD`,
 * THU-893) — the AAD here MUST come from the row's own key_id, mirroring the
 * client; DEKs are AES-256-GCM decrypt-only.
 *
 * SKIPS rows that will not open, reporting them on stderr, rather than failing
 * the run (THU-871). This is break-glass recovery and it needs exactly ONE
 * key_id — the one the requested cell was written under. Aborting on an
 * unrelated row let a single junk `wrapped_keys` row (planted by a malicious
 * server, or left stranded by a rotation) deny the operator access to every
 * cell on the account, including ones whose own key unwraps perfectly. If the
 * cell's key is among the skipped rows the caller fails anyway, with a message
 * naming that specific key_id.
 */
export const unwrapKeyring = async (entries: WrappedKeyEntry[], ak: CryptoKey): Promise<Map<KeyId, CryptoKey>> => {
  const deks = new Map<KeyId, CryptoKey>()
  const skipped: KeyId[] = []
  for (const { keyId, wrappedKey } of entries) {
    try {
      const blob = base64ToBytes(wrappedKey)
      const dek = await crypto.subtle.unwrapKey(
        'raw',
        blob.slice(12) as BufferSource,
        ak,
        { name: 'AES-GCM', iv: blob.slice(0, 12) as BufferSource, additionalData: dekWrapAAD(keyId) as BufferSource },
        'AES-GCM',
        false,
        ['decrypt'],
      )
      deks.set(keyId, dek)
    } catch {
      skipped.push(keyId)
    }
  }
  if (skipped.length > 0) {
    console.error(
      `Warning: ${skipped.length} keyring row(s) did not unwrap under the recovered AK and were skipped: ` +
        `${skipped.join(', ')}. They are wrapped under a different AK (stranded or planted). ` +
        'Cells written under those key_ids are not recoverable with this key.',
    )
  }
  return deks
}

export type DecryptedCell = {
  plaintext: string
  /** False when the stored value carried no `__enc:` prefix (returned as-is). */
  wasEncrypted: boolean
}

/**
 * Decrypt one stored cell value. Dispatches on the wire format:
 * - v2 `__enc:v2:<key_id>:<iv>:<ct>` — AES-256-GCM with the DEK for `key_id`
 *   and AAD = encodeAAD(table, column, rowId, keyId)
 * - legacy v1 `__enc:<iv>:<ct>` — the reserved `"v1"` DEK, NO AAD
 * - anything else — plaintext, returned unchanged with `wasEncrypted: false`
 */
export const decryptCellValue = async (
  value: string,
  deks: Map<KeyId, CryptoKey>,
  ctx: EncryptionContext,
): Promise<DecryptedCell> => {
  if (!value.startsWith(encPrefix)) {
    return { plaintext: value, wasEncrypted: false }
  }

  const decrypt = async (keyId: KeyId, ivBase64: string, ctBase64: string, additionalData?: Uint8Array) => {
    const dek = deks.get(keyId)
    if (!dek) {
      throw new Error(`No DEK "${keyId}" in the keyring (have: ${[...deks.keys()].join(', ') || 'none'})`)
    }
    try {
      const plaintext = await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: base64ToBytes(ivBase64) as BufferSource,
          additionalData: additionalData as BufferSource,
        },
        dek,
        base64ToBytes(ctBase64) as BufferSource,
      )
      return new TextDecoder().decode(plaintext)
    } catch (err) {
      throw new Error(
        `AES-GCM decryption failed for key "${keyId}". Either the ciphertext belongs to a ` +
          `DIFFERENT KEY — most often another account's row, since row ids are not unique ` +
          `across accounts and the AAD carries no account component — or the AAD does not ` +
          `match (table/column/row-id), or the ciphertext is corrupt.`,
        { cause: err },
      )
    }
  }

  if (value.startsWith(encV2Prefix)) {
    const segments = value.slice(encV2Prefix.length).split(':')
    if (segments.length !== 3) {
      throw new Error(`Malformed v2 encrypted value: expected __enc:v2:<key_id>:<iv>:<ct>`)
    }
    const [keyId, iv, ct] = segments
    const aad = encodeAAD(ctx.table, ctx.column, ctx.rowId, keyId)
    return { plaintext: await decrypt(keyId, iv, ct, aad), wasEncrypted: true }
  }

  const segments = value.slice(encPrefix.length).split(':')
  if (segments.length !== 2) {
    throw new Error(`Malformed v1 encrypted value: expected __enc:<iv>:<ct>`)
  }
  const [iv, ct] = segments
  return { plaintext: await decrypt(legacyKeyId, iv, ct), wasEncrypted: true }
}

// =============================================================================
// CLI
// =============================================================================

/** The two secrets, and the removed argv flags that used to carry them. */
const secretSpecs = {
  privateKey: {
    label: 'operator escrow private key',
    envVar: 'ORG_ESCROW_PRIVATE_KEY',
    fileFlag: 'private-key-file',
    removedFlag: 'private-key',
  },
  dbUrl: {
    label: 'database URL',
    envVar: 'DATABASE_URL',
    fileFlag: 'db-url-file',
    removedFlag: 'db-url',
  },
} as const

const usage = `Org Escrow Decrypt (THU-804 POC)

Recovers a user's Account Key from their org escrow envelope and decrypts one
encrypted cell. Requires the operator's OFFLINE escrow private key.

Usage:
  ORG_ESCROW_PRIVATE_KEY=<base64 private key> DATABASE_URL=postgresql://user:pass@host:port/db \\
    bun scripts/org-escrow-decrypt.ts \\
      --user-id <user id> \\
      --table <table> --column <column> --row-id <row id>

Secrets are NEVER passed as arguments — argv is visible to every process on the
machine (\`ps\`, /proc/<pid>/cmdline) and lands in shell history. Give each one
either as the env var above, or as a file holding just that value:

  --private-key-file <path>   file containing the base64 private key
  --db-url-file <path>        file containing the postgres connection URL

Exactly one source per secret; passing both the file and the env var is an error.
Use /dev/stdin as a path to pipe one in.

Allowed --table/--column pairs (from shared/e2ee-types.ts encryptedColumnsMap):
${Object.entries(encryptedColumnsMap)
  .map(([table, columns]) => `  ${table}: ${columns.join(', ')}`)
  .join('\n')}

Only the recovered plaintext is printed to stdout; diagnostics go to stderr.`

export type SecretSource = {
  /** Human name for the secret, used in error messages. */
  label: string
  /** Env var carrying the secret value itself. */
  envVar: string
  /** Flag naming a FILE that holds the value (never the value itself). */
  fileFlag: string
  /** Value of `--<fileFlag>`, if given. */
  filePath?: string
  /** Value of `envVar`, if set. */
  envValue?: string
}

/**
 * Resolve one secret from exactly one of its two sources: an env var holding
 * the value, or a file whose contents are the value.
 *
 * Deliberately no argv source. Command-line arguments are world-readable for
 * the life of the process (`ps`, `/proc/<pid>/cmdline`) and persist in shell
 * history; the escrow private key opens every escrowed account and the DB URL
 * carries its own credentials. An env var is readable only by the same user
 * (and root), and a file the operator already keeps at rest is friendlier still
 * for a PKCS8 key.
 *
 * Throws — naming the source, never the value — when neither source is given,
 * when both are, or when the file is unreadable or blank.
 */
export const resolveSecret = ({ label, envVar, fileFlag, filePath, envValue }: SecretSource): string => {
  const fromEnv = envValue !== undefined && envValue !== '' ? envValue : undefined
  if (filePath !== undefined && fromEnv !== undefined) {
    throw new Error(`${label}: pass either --${fileFlag} or ${envVar}, not both`)
  }

  if (filePath !== undefined) {
    const contents = (() => {
      try {
        return readFileSync(filePath, 'utf8')
      } catch (err) {
        throw new Error(`${label}: cannot read --${fileFlag} ${filePath}`, { cause: err })
      }
    })()
    const secret = contents.trim()
    if (secret === '') {
      throw new Error(`${label}: --${fileFlag} ${filePath} is empty`)
    }
    return secret
  }

  if (fromEnv !== undefined) {
    const secret = fromEnv.trim()
    if (secret === '') {
      throw new Error(`${label}: ${envVar} is set but blank`)
    }
    return secret
  }

  throw new Error(`${label}: set ${envVar} or pass --${fileFlag} <path>`)
}

type CliArgs = {
  userId: string
  table: string
  column: string
  rowId: string
  dbUrl: string
  privateKey: string
}

const parseCliArgs = (): CliArgs => {
  const fail = (message: string): never => {
    console.error(`Error: ${message}\n`)
    console.error(usage)
    process.exit(1)
  }

  // Checked before parseArgs, which would only say "unknown option": anyone
  // reaching for the old flags has just leaked the secret to `ps`.
  const removed = Object.values(secretSpecs).filter(({ removedFlag }) =>
    process.argv.some((arg) => arg === `--${removedFlag}` || arg.startsWith(`--${removedFlag}=`)),
  )
  if (removed.length > 0) {
    fail(
      `${removed.map(({ removedFlag }) => `--${removedFlag}`).join(' and ')} no longer exist — secrets on argv are ` +
        `world-readable via \`ps\`. Use ${removed.map(({ envVar }) => envVar).join('/')} or ` +
        `${removed.map(({ fileFlag }) => `--${fileFlag}`).join('/')} instead, and rotate anything you just passed.`,
    )
  }

  const parsed = (() => {
    try {
      return parseArgs({
        options: {
          'user-id': { type: 'string' },
          table: { type: 'string' },
          column: { type: 'string' },
          'row-id': { type: 'string' },
          'private-key-file': { type: 'string' },
          'db-url-file': { type: 'string' },
          help: { type: 'boolean', short: 'h' },
        },
      })
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err))
    }
  })()

  if (parsed.values.help) {
    console.error(usage)
    process.exit(0)
  }

  const required = ['user-id', 'table', 'column', 'row-id'] as const
  const missing = required.filter((name) => !parsed.values[name])
  if (missing.length > 0) {
    fail(`missing required argument(s): ${missing.map((name) => `--${name}`).join(', ')}`)
  }

  const { table, column } = parsed.values
  const allowedColumns = encryptedColumnsMap[table!]
  if (!allowedColumns) {
    fail(`unknown table "${table}" — allowed: ${Object.keys(encryptedColumnsMap).join(', ')}`)
  }
  if (!allowedColumns!.includes(column!)) {
    fail(`column "${column}" is not an encrypted column of "${table}" — allowed: ${allowedColumns!.join(', ')}`)
  }

  const secret = (spec: (typeof secretSpecs)[keyof typeof secretSpecs], filePath: string | undefined): string => {
    try {
      const value = resolveSecret({ ...spec, filePath, envValue: process.env[spec.envVar] })
      // Name the source, never the value — an operator holding several
      // historical escrow keys needs to know which one this run used.
      console.error(`Using ${spec.label} from ${filePath ?? `$${spec.envVar}`}`)
      return value
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err))
    }
  }

  return {
    userId: parsed.values['user-id']!,
    table: table!,
    column: column!,
    rowId: parsed.values['row-id']!,
    dbUrl: secret(secretSpecs.dbUrl, parsed.values['db-url-file']),
    privateKey: secret(secretSpecs.privateKey, parsed.values['private-key-file']),
  }
}

const main = async (): Promise<void> => {
  const args = parseCliArgs()
  const sql = postgres(args.dbUrl, { max: 1, onnotice: () => {} })

  try {
    const envelopeRows = await sql<{ wrapped_ak: string }[]>`
      SELECT wrapped_ak FROM org_envelopes WHERE user_id = ${args.userId}
    `
    const envelopeRow = envelopeRows[0]
    if (!envelopeRow) {
      throw new Error(
        `No org escrow envelope for user ${args.userId} — the account was set up before escrow was enabled, ` +
          'or ORG_ESCROW_ENABLED was never turned on',
      )
    }
    console.error('Found org envelope')

    const ak = await unwrapEscrowedAK(parseOrgEnvelope(envelopeRow.wrapped_ak), args.privateKey, args.userId)
    console.error('Account Key recovered')

    const keyRows = await sql<{ key_id: string; wrapped_key: string }[]>`
      SELECT key_id, wrapped_key FROM wrapped_keys WHERE user_id = ${args.userId}
    `
    if (keyRows.length === 0) {
      throw new Error(`No wrapped_keys rows for user ${args.userId} — the account has no v2 keyring`)
    }
    const deks = await unwrapKeyring(
      keyRows.map((row) => ({ keyId: row.key_id, wrappedKey: row.wrapped_key })),
      ak,
    )
    console.error(`Keyring unwrapped (${deks.size} DEK(s): ${[...deks.keys()].join(', ')})`)

    // Data tables live in the `powersync` Postgres schema; identifiers are safe —
    // both were validated against encryptedColumnsMap above.
    //
    // MUST be scoped by user_id. Row ids are NOT unique across accounts: every
    // synced data table is keyed on `(id, user_id)` (see
    // `backend/src/db/powersync-schema.ts`), and the reconciled defaults —
    // tasks, models, prompts, skills, modes, model_profiles, agents — ship
    // FIXED ids, so one id matches one row per account that seeded it. Without
    // the scope this returned an arbitrary account's row and then decrypted it
    // under the requested account's DEK. The AAD is table ‖ column ‖ row_id ‖
    // key_id and carries no account component, so it matched perfectly and the
    // only symptom was a bare GCM auth-tag failure that read as corruption.
    const valueRows = await sql<Record<string, string | null>[]>`
      SELECT ${sql(args.column)} FROM ${sql(`powersync.${args.table}`)}
      WHERE id = ${args.rowId} AND user_id = ${args.userId}
    `
    const valueRow = valueRows[0]
    if (!valueRow) {
      throw new Error(`No row with id ${args.rowId} in powersync.${args.table} for user ${args.userId}`)
    }
    const value = valueRow[args.column]
    if (value === null || value === undefined) {
      throw new Error(`Row ${args.rowId} has NULL in ${args.table}.${args.column}`)
    }

    const result = await decryptCellValue(value, deks, { table: args.table, column: args.column, rowId: args.rowId })
    if (!result.wasEncrypted) {
      console.error('Note: the stored value was not encrypted — printing it as-is')
    }
    console.log(result.plaintext)
  } finally {
    await sql.end()
  }
}

if (import.meta.main) {
  await main()
}
