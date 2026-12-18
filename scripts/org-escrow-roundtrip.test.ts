/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * DB-free round trip of the THU-804 escrow tooling: keygen → the REAL frontend
 * wrap (`wrapAKForOrg` from src/crypto/primitives.ts, hybrid 0x02) → the decrypt
 * script's exported functions. Proves the operator tooling inverts exactly what
 * the client writes.
 */

import { describe, expect, test } from 'bun:test'
import { importOrgPublicKey, wrapAKForOrg } from '../src/crypto/primitives'
import {
  dekWrapAAD,
  encPrefix,
  encV2Prefix,
  encodeAAD,
  isOrgEnvelopeShape,
  legacyKeyId,
  mlkemCiphertextLength,
  mlkemSecretKeyLength,
  orgEnvelopeLength,
  orgEnvelopeVersion,
  orgEscrowKeyVersion,
  orgEscrowPublicKeyLength,
  p256RawPublicKeyLength,
} from '../shared/e2ee-types'
import {
  decryptCellValue,
  parseOperatorPrivateKey,
  parseOrgEnvelope,
  unwrapEscrowedAK,
  unwrapKeyring,
} from './org-escrow-decrypt'
import { generateEscrowKeypair } from './org-escrow-keygen'

const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')

const userId = 'user-escrowed'

/** The client's hybrid escrow wrap, as `buildOrgEnvelope` calls it. */
const escrowAk = async (ak: CryptoKey, pin: string, forUserId = userId): Promise<string> =>
  wrapAKForOrg(ak, await importOrgPublicKey(pin), forUserId)

/** An operator private key as the pre-hybrid keygen printed it: P-256 PKCS8 only. */
const generateP256PrivateKey = async (): Promise<string> => {
  const keypair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
  return toBase64(new Uint8Array(await crypto.subtle.exportKey('pkcs8', keypair.privateKey)))
}

const generateAk = (): Promise<CryptoKey> =>
  crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['wrapKey', 'unwrapKey']) as Promise<CryptoKey>

const mintWrappedDek = async (ak: CryptoKey, keyId: string): Promise<{ dek: CryptoKey; wrappedKey: string }> => {
  const dek = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const wrapped = new Uint8Array(
    await crypto.subtle.wrapKey('raw', dek, ak, {
      name: 'AES-GCM',
      iv,
      additionalData: dekWrapAAD(keyId) as BufferSource,
    }),
  )
  const blob = new Uint8Array(iv.length + wrapped.length)
  blob.set(iv, 0)
  blob.set(wrapped, iv.length)
  return { dek, wrappedKey: toBase64(blob) }
}

const encryptV2 = async (plaintext: string, dek: CryptoKey, aad: Uint8Array, keyId: string): Promise<string> => {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad as BufferSource },
      dek,
      new TextEncoder().encode(plaintext),
    ),
  )
  return `${encV2Prefix}${keyId}:${toBase64(iv)}:${toBase64(ct)}`
}

const encryptV1 = async (plaintext: string, dek: CryptoKey): Promise<string> => {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, dek, new TextEncoder().encode(plaintext)),
  )
  return `${encPrefix}${toBase64(iv)}:${toBase64(ct)}`
}

describe('org escrow round trip (keygen → frontend wrap → decrypt tool)', () => {
  test('recovers a v2 value through the full escrow pipeline', async () => {
    const keypair = await generateEscrowKeypair()

    const ak = await generateAk()
    const envelope = await escrowAk(ak, keypair.publicKey)
    const primary = await mintWrappedDek(ak, '0')

    const ctx = { table: 'tasks', column: 'item', rowId: 'row-123' }
    const wire = await encryptV2('the secret task', primary.dek, encodeAAD(ctx.table, ctx.column, ctx.rowId, '0'), '0')

    const recoveredAk = await unwrapEscrowedAK(parseOrgEnvelope(envelope), keypair.privateKey, userId)
    const deks = await unwrapKeyring([{ keyId: '0', wrappedKey: primary.wrappedKey }], recoveredAk)
    const result = await decryptCellValue(wire, deks, ctx)

    expect(result).toEqual({ plaintext: 'the secret task', wasEncrypted: true })
  })

  test('recovers a legacy v1 value with the "v1" DEK and no AAD', async () => {
    const keypair = await generateEscrowKeypair()
    const ak = await generateAk()
    const envelope = await escrowAk(ak, keypair.publicKey)
    const legacy = await mintWrappedDek(ak, legacyKeyId)

    const wire = await encryptV1('legacy plaintext', legacy.dek)

    const recoveredAk = await unwrapEscrowedAK(parseOrgEnvelope(envelope), keypair.privateKey, userId)
    const deks = await unwrapKeyring([{ keyId: legacyKeyId, wrappedKey: legacy.wrappedKey }], recoveredAk)
    const result = await decryptCellValue(wire, deks, { table: 'tasks', column: 'item', rowId: 'row-123' })

    expect(result).toEqual({ plaintext: 'legacy plaintext', wasEncrypted: true })
  })

  test('a junk keyring row cannot deny recovery of a cell whose own key opens (THU-871)', async () => {
    // `unwrapKeyring` used to throw on the first row that would not open, so one
    // planted or stranded row DoSed the operator's break-glass recovery for the
    // whole account — including cells whose key unwraps perfectly.
    const keypair = await generateEscrowKeypair()
    const ak = await generateAk()
    const envelope = await escrowAk(ak, keypair.publicKey)
    const primary = await mintWrappedDek(ak, '0')
    // Wrapped under a different AK: the shape of a planted or stranded row.
    const stranded = await mintWrappedDek(await generateAk(), '7')

    const ctx = { table: 'tasks', column: 'item', rowId: 'row-123' }
    const aad = encodeAAD(ctx.table, ctx.column, ctx.rowId, '0')
    const wire = await encryptV2('still recoverable', primary.dek, aad, '0')

    const recoveredAk = await unwrapEscrowedAK(parseOrgEnvelope(envelope), keypair.privateKey, userId)
    const deks = await unwrapKeyring(
      [
        { keyId: '0', wrappedKey: primary.wrappedKey },
        { keyId: '7', wrappedKey: stranded.wrappedKey },
      ],
      recoveredAk,
    )

    expect([...deks.keys()]).toEqual(['0'])
    expect(await decryptCellValue(wire, deks, ctx)).toEqual({ plaintext: 'still recoverable', wasEncrypted: true })
  })

  test('a row relabelled under a different key_id is skipped, not unwrapped (THU-893)', async () => {
    // The wrap binds key_id as AAD, so serving a genuine blob under another id
    // (the relabelling attack) fails the auth tag in the operator tool exactly
    // as it does in the client.
    const keypair = await generateEscrowKeypair()
    const ak = await generateAk()
    const envelope = await escrowAk(ak, keypair.publicKey)
    const v1Row = await mintWrappedDek(ak, legacyKeyId)

    const recoveredAk = await unwrapEscrowedAK(parseOrgEnvelope(envelope), keypair.privateKey, userId)
    const deks = await unwrapKeyring(
      [
        { keyId: legacyKeyId, wrappedKey: v1Row.wrappedKey },
        { keyId: '1', wrappedKey: v1Row.wrappedKey },
      ],
      recoveredAk,
    )

    expect([...deks.keys()]).toEqual([legacyKeyId])
  })

  test('a cell written under a skipped key_id still fails, naming that key_id', async () => {
    const keypair = await generateEscrowKeypair()
    const ak = await generateAk()
    const envelope = await escrowAk(ak, keypair.publicKey)
    const stranded = await mintWrappedDek(await generateAk(), '7')

    const ctx = { table: 'tasks', column: 'item', rowId: 'row-123' }
    const wire = await encryptV2('unreachable', stranded.dek, encodeAAD(ctx.table, ctx.column, ctx.rowId, '7'), '7')

    const recoveredAk = await unwrapEscrowedAK(parseOrgEnvelope(envelope), keypair.privateKey, userId)
    const deks = await unwrapKeyring([{ keyId: '7', wrappedKey: stranded.wrappedKey }], recoveredAk)

    await expect(decryptCellValue(wire, deks, ctx)).rejects.toThrow('No DEK "7"')
  })

  test('passes unencrypted values through unchanged', async () => {
    const result = await decryptCellValue('just plaintext', new Map(), { table: 'tasks', column: 'item', rowId: 'x' })
    expect(result).toEqual({ plaintext: 'just plaintext', wasEncrypted: false })
  })

  test('rejects a mismatched operator private key with a descriptive error', async () => {
    const rightKeypair = await generateEscrowKeypair()
    const wrongKeypair = await generateEscrowKeypair()
    const ak = await generateAk()
    const envelope = await escrowAk(ak, rightKeypair.publicKey)

    await expect(unwrapEscrowedAK(parseOrgEnvelope(envelope), wrongKeypair.privateKey, userId)).rejects.toThrow(
      /private key does not match the escrow envelope/,
    )
  })

  test('rejects an unknown envelope version byte', async () => {
    const keypair = await generateEscrowKeypair()
    const ak = await generateAk()
    const envelope = Buffer.from(await escrowAk(ak, keypair.publicKey), 'base64')
    envelope[0] = 0x03

    expect(() => parseOrgEnvelope(envelope.toString('base64'))).toThrow(/Unsupported org envelope version: 0x03/)
  })

  test('fails v2 decryption on an AAD mismatch (wrong row id)', async () => {
    const keypair = await generateEscrowKeypair()
    const ak = await generateAk()
    const envelope = await escrowAk(ak, keypair.publicKey)
    const primary = await mintWrappedDek(ak, '0')

    const wire = await encryptV2('bound value', primary.dek, encodeAAD('tasks', 'item', 'row-123', '0'), '0')

    const recoveredAk = await unwrapEscrowedAK(parseOrgEnvelope(envelope), keypair.privateKey, userId)
    const deks = await unwrapKeyring([{ keyId: '0', wrappedKey: primary.wrappedKey }], recoveredAk)

    // `fix: scope escrow row lookup by user_id` reworded this error to lead with
    // the wrong-key case (another account's row), since row ids are not unique
    // across accounts. Match the AAD clause rather than the old "AAD mismatch"
    // wording, and AWAIT the assertion — without it the rejection is unobserved
    // and the test passes vacuously.
    await expect(decryptCellValue(wire, deks, { table: 'tasks', column: 'item', rowId: 'other-row' })).rejects.toThrow(
      /AAD does not match/,
    )
  })

  test('the client writes the exact 0x02 shape the server accepts', async () => {
    const keypair = await generateEscrowKeypair()
    const envelope = await escrowAk(await generateAk(), keypair.publicKey)
    const bytes = Buffer.from(envelope, 'base64')

    expect(bytes).toHaveLength(orgEnvelopeLength)
    expect(bytes[0]).toBe(orgEnvelopeVersion)
    expect(isOrgEnvelopeShape(envelope)).toBe(true)
  })

  test('an envelope moved onto another account does not open for it', async () => {
    // A server (or anyone with write access to org_envelopes) copying user A's
    // row onto user B must not hand the operator A's key while they believe
    // they are recovering B — the user id is sealed into the AAD.
    const keypair = await generateEscrowKeypair()
    const envelope = await escrowAk(await generateAk(), keypair.publicKey, 'user-a')

    await expect(unwrapEscrowedAK(parseOrgEnvelope(envelope), keypair.privateKey, 'user-b')).rejects.toThrow(
      /private key does not match the escrow envelope/,
    )
  })

  test('the envelope still opens for the account it was sealed to', async () => {
    const keypair = await generateEscrowKeypair()
    const ak = await generateAk()
    const envelope = await escrowAk(ak, keypair.publicKey, 'user-a')
    const primary = await mintWrappedDek(ak, '0')

    const recoveredAk = await unwrapEscrowedAK(parseOrgEnvelope(envelope), keypair.privateKey, 'user-a')
    const deks = await unwrapKeyring([{ keyId: '0', wrappedKey: primary.wrappedKey }], recoveredAk)

    expect([...deks.keys()]).toEqual(['0'])
  })

  test('a tampered byte anywhere in a 0x02 envelope is refused', async () => {
    const keypair = await generateEscrowKeypair()
    const envelope = Buffer.from(await escrowAk(await generateAk(), keypair.publicKey), 'base64')
    // One byte in each region: ephemeral key, ML-KEM ciphertext, iv, sealed AK.
    const mlkemStart = 1 + p256RawPublicKeyLength
    const ivStart = mlkemStart + mlkemCiphertextLength
    for (const offset of [1 + 9, mlkemStart + 400, ivStart + 6, orgEnvelopeLength - 1]) {
      const tampered = Buffer.from(envelope)
      tampered[offset] ^= 0x01
      await expect(
        unwrapEscrowedAK(parseOrgEnvelope(tampered.toString('base64')), keypair.privateKey, userId),
      ).rejects.toThrow(/private key does not match the escrow envelope/)
    }
  })

  test('refuses a P-256-only operator private key by name', async () => {
    const keypair = await generateEscrowKeypair()
    const envelope = parseOrgEnvelope(await escrowAk(await generateAk(), keypair.publicKey))

    await expect(unwrapEscrowedAK(envelope, await generateP256PrivateKey(), userId)).rejects.toThrow(
      /not a hybrid escrow key/,
    )
  })

  test('refuses a hybrid-versioned private key with no P-256 half', () => {
    const truncated = new Uint8Array(1 + mlkemSecretKeyLength)
    truncated[0] = orgEscrowKeyVersion
    expect(() => parseOperatorPrivateKey(toBase64(truncated))).toThrow(/not a hybrid escrow key/)
  })

  test('refuses a P-256-only 0x01 envelope', () => {
    const envelope = new Uint8Array(106)
    envelope[0] = 0x01
    expect(() => parseOrgEnvelope(toBase64(envelope))).toThrow(/Unsupported org envelope version: 0x01/)
  })

  test('keygen emits a hybrid pin the client accepts and a private key that opens it', async () => {
    const keypair = await generateEscrowKeypair()
    const pin = Buffer.from(keypair.publicKey, 'base64')
    expect(pin).toHaveLength(orgEscrowPublicKeyLength)
    expect(pin[0]).toBe(orgEscrowKeyVersion)
    expect(pin[1]).toBe(0x04) // uncompressed P-256 point
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', pin))
    expect(keypair.fingerprint).toBe(toBase64(digest))

    await expect(importOrgPublicKey(keypair.publicKey)).resolves.toBeDefined()
    const envelope = await escrowAk(await generateAk(), keypair.publicKey)
    await expect(unwrapEscrowedAK(parseOrgEnvelope(envelope), keypair.privateKey, userId)).resolves.toBeDefined()
  })
})
