/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { ed25519 } from '@noble/curves/ed25519.js'

/** DER header of an Ed25519 SubjectPublicKeyInfo (RFC 8410): the 32-byte raw key follows it. */
const spkiPrefix = Uint8Array.from([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00])
const rawKeyLength = 32
const signatureLength = 64

const isEd25519 = (algorithm: AlgorithmIdentifier): boolean =>
  (typeof algorithm === 'string' ? algorithm : algorithm.name).toLowerCase() === 'ed25519'

const toBytes = (source: BufferSource): Uint8Array =>
  ArrayBuffer.isView(source)
    ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
    : new Uint8Array(source)

/** The raw public key in `keyData`, or undefined when it is not a well-formed Ed25519 `raw` or `spki` key. */
const parsePublicKey = (format: KeyFormat, keyData: BufferSource): Uint8Array | undefined => {
  const bytes = toBytes(keyData)
  if (format === 'raw') {
    return bytes.length === rawKeyLength ? bytes.slice() : undefined
  }
  const hasPrefix = spkiPrefix.every((byte, i) => bytes[i] === byte)
  return bytes.length === spkiPrefix.length + rawKeyLength && hasPrefix ? bytes.slice(spkiPrefix.length) : undefined
}

/**
 * Teaches `subtle` to import, export and verify with Ed25519 public keys when its engine lacks the algorithm.
 * WebViews before Chromium 137 (older Android System WebView builds) reject Ed25519 with `NotSupportedError`,
 * which breaks Tinfoil's attestation: its Sigstore trusted root holds an Ed25519 transparency log key.
 * The native implementation is always tried first; only public keys fall back, verified by `@noble/curves`
 * under RFC 8032's strict rules like WebCrypto.
 */
export const installEd25519SubtleFallback = (subtle: SubtleCrypto): void => {
  const fallbackKeys = new WeakMap<CryptoKey, Uint8Array>()
  const nativeImportKey = subtle.importKey.bind(subtle)
  const nativeExportKey = subtle.exportKey.bind(subtle)
  const nativeVerify = subtle.verify.bind(subtle)

  const importKey = async (
    format: KeyFormat,
    keyData: BufferSource | JsonWebKey,
    algorithm: AlgorithmIdentifier,
    extractable: boolean,
    keyUsages: KeyUsage[],
  ): Promise<CryptoKey> => {
    try {
      return await nativeImportKey(format as 'raw', keyData as BufferSource, algorithm, extractable, keyUsages)
    } catch (error) {
      const unsupported = error instanceof Error && error.name === 'NotSupportedError'
      const verifyOnly = keyUsages.every((usage) => usage === 'verify')
      const publicKey =
        unsupported && verifyOnly && isEd25519(algorithm) && format !== 'jwk' && format !== 'pkcs8'
          ? parsePublicKey(format, keyData as BufferSource)
          : undefined
      if (!publicKey) {
        throw error
      }
      const key = { type: 'public', extractable, algorithm: { name: 'Ed25519' }, usages: keyUsages } as CryptoKey
      fallbackKeys.set(key, publicKey)
      return key
    }
  }

  const exportKey = async (format: KeyFormat, key: CryptoKey): Promise<ArrayBuffer | JsonWebKey> => {
    const publicKey = fallbackKeys.get(key)
    if (!publicKey) {
      return nativeExportKey(format, key)
    }
    if (!key.extractable || (format !== 'raw' && format !== 'spki')) {
      throw new DOMException(`Cannot export this Ed25519 key as ${format}`, 'InvalidAccessError')
    }
    return new Uint8Array(format === 'raw' ? publicKey : [...spkiPrefix, ...publicKey]).buffer
  }

  const verify = async (
    algorithm: AlgorithmIdentifier,
    key: CryptoKey,
    signature: BufferSource,
    data: BufferSource,
  ): Promise<boolean> => {
    const publicKey = fallbackKeys.get(key)
    if (!publicKey) {
      return nativeVerify(algorithm, key, signature, data)
    }
    if (!isEd25519(algorithm)) {
      throw new DOMException('The key is an Ed25519 key', 'InvalidAccessError')
    }
    const signatureBytes = toBytes(signature)
    return (
      signatureBytes.length === signatureLength &&
      ed25519.verify(signatureBytes, toBytes(data), publicKey, { zip215: false })
    )
  }

  Object.assign(subtle, { importKey, exportKey, verify })
}
