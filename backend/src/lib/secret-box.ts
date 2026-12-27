/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getSettings, type Settings } from '@/config/settings'
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import { createCipheriv, createDecipheriv, createHash, hkdfSync } from 'node:crypto'

/*
 * Seals a string at rest. Per value: encapsulate to an ML-KEM-768 public key, expand the shared
 * secret with HKDF-SHA-256 into an AES-256-GCM key and nonce, and store the KEM ciphertext and the
 * AES-GCM ciphertext in one text envelope: `$tbs1$<kid>$<base64url(kemCt | aesCt | tag)>`.
 * Every value has a fresh shared secret, so the derived nonce is never reused under a key.
 * ML-KEM is a product requirement. AES-256-GCM alone would already resist a quantum attacker on a
 * leaked database, and both halves of the key pair derive from the one symmetric key, so the KEM
 * adds no key separation.
 */

const envelopePrefix = '$tbs1$'
const envelopePattern = /^\$tbs1\$([0-9a-f]{8})\$([A-Za-z0-9_-]+)$/
const kemCipherTextLength = 1088
const tagLength = 16
const seedInfo = 'thunderbolt-secrets ml-kem-768 seed'
const boxInfo = 'thunderbolt-secret-box v1'

type KeyPair = { publicKey: Uint8Array; secretKey: Uint8Array }

type Keyring = {
  /** Id of the key that seals new values. */
  kid: string
  keys: ReadonlyMap<string, KeyPair>
}

/** The envelope prefix of values sealed under `kid`, for finding the ones that are not. */
export const envelopePrefixFor = (kid: string): string => `${envelopePrefix}${kid}$`

/** Derives the ML-KEM-768 key pair of a base64 root key: HKDF-SHA-256 expands it into the 64-byte keygen seed. */
const deriveKeyPair = (base64Key: string): KeyPair => {
  const seed = Buffer.from(hkdfSync('sha256', Buffer.from(base64Key, 'base64'), '', seedInfo, 64))
  return ml_kem768.keygen(seed)
}

/** The key id stored in envelopes: the first 8 hex chars of SHA-256 of the public key. */
const keyId = (publicKey: Uint8Array): string => createHash('sha256').update(publicKey).digest('hex').slice(0, 8)

/** Builds a keyring from the settings' encryption key and retired decryption keys. */
const buildKeyring = ({ secretsEncryptionKey, secretsDecryptionKeys }: Settings): Keyring => {
  const current = deriveKeyPair(secretsEncryptionKey)
  const kid = keyId(current.publicKey)
  const keys = new Map([[kid, current]])
  for (const key of secretsDecryptionKeys) {
    const pair = deriveKeyPair(key)
    keys.set(keyId(pair.publicKey), pair)
  }
  return { kid, keys }
}

let cached: { signature: string; keyring: Keyring } | null = null

/** The keyring for the current settings, derived once per distinct key set (ML-KEM keygen is ~0.5 ms). */
const getKeyring = (): Keyring => {
  const settings = getSettings()
  const signature = [settings.secretsEncryptionKey, ...settings.secretsDecryptionKeys].join(',')
  if (cached?.signature !== signature) {
    cached = { signature, keyring: buildKeyring(settings) }
  }
  return cached.keyring
}

/** The id of the key that seals new values. */
export const getCurrentKeyId = (): string => getKeyring().kid

/** Expands a per-value ML-KEM shared secret into a 32-byte AES-256-GCM key and a 12-byte nonce. */
const aesKeyAndNonce = (sharedSecret: Uint8Array) => {
  const material = Buffer.from(hkdfSync('sha256', sharedSecret, '', boxInfo, 44))
  return { key: material.subarray(0, 32), nonce: material.subarray(32) }
}

/** Whether `value` is a sealed envelope (of any key), as opposed to plaintext from an older release. */
export const isSealed = (value: string): boolean => envelopePattern.test(value)

/** Seals `plaintext` under the current key into a text envelope. */
export const sealSecret = (plaintext: string): string => {
  const { kid, keys } = getKeyring()
  const { cipherText: kemCipherText, sharedSecret } = ml_kem768.encapsulate(keys.get(kid)!.publicKey)
  const { key, nonce } = aesKeyAndNonce(sharedSecret)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: tagLength })
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const payload = Buffer.concat([kemCipherText, body, cipher.getAuthTag()])
  return `${envelopePrefixFor(kid)}${payload.toString('base64url')}`
}

/**
 * Opens a stored value. A value without the envelope prefix is returned unchanged (plaintext written
 * before sealing existed). Throws, naming the key id but never the value, on a malformed envelope, an
 * unknown key id or a value that fails authentication.
 */
export const openSecret = (stored: string): string => {
  if (!stored.startsWith(envelopePrefix)) {
    return stored
  }
  const match = envelopePattern.exec(stored)
  if (!match) {
    throw new Error('A stored secret has a malformed envelope')
  }
  const [, kid, encoded] = match
  const pair = getKeyring().keys.get(kid)
  if (!pair) {
    throw new Error(
      `A stored secret is sealed under key ${kid}, which is not in SECRETS_ENCRYPTION_KEY or SECRETS_DECRYPTION_KEYS`,
    )
  }
  const payload = Buffer.from(encoded, 'base64url')
  if (payload.length < kemCipherTextLength + tagLength) {
    throw new Error(`A stored secret sealed under key ${kid} is truncated`)
  }
  const kemCipherText = payload.subarray(0, kemCipherTextLength)
  const body = payload.subarray(kemCipherTextLength, payload.length - tagLength)
  const tag = payload.subarray(payload.length - tagLength)
  const { key, nonce } = aesKeyAndNonce(ml_kem768.decapsulate(kemCipherText, pair.secretKey))
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: tagLength })
  decipher.setAuthTag(tag)
  try {
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
  } catch {
    throw new Error(`A stored secret sealed under key ${kid} failed authentication: it was altered or the key is wrong`)
  }
}
