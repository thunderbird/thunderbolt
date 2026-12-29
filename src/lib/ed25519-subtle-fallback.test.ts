/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { ed25519 } from '@noble/curves/ed25519.js'
import { installEd25519SubtleFallback } from './ed25519-subtle-fallback'

const spkiPrefix = Uint8Array.from([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00])

/** A SubtleCrypto like an Android WebView before Chromium 137: everything but Ed25519 works. */
const createSubtleWithoutEd25519 = (): SubtleCrypto => {
  const native = crypto.subtle
  return {
    importKey: async (...args: Parameters<SubtleCrypto['importKey']>) => {
      const [, , algorithm] = args
      if ((typeof algorithm === 'string' ? algorithm : algorithm.name) === 'Ed25519') {
        throw new DOMException('Algorithm: Unrecognized name', 'NotSupportedError')
      }
      return native.importKey(...args)
    },
    exportKey: native.exportKey.bind(native),
    verify: native.verify.bind(native),
  } as SubtleCrypto
}

const secretKey = ed25519.utils.randomSecretKey()
const rawPublicKey = ed25519.getPublicKey(secretKey)
const spki = new Uint8Array([...spkiPrefix, ...rawPublicKey])
const message = new TextEncoder().encode('transparency log checkpoint')
const signature = ed25519.sign(message, secretKey)

describe('installEd25519SubtleFallback', () => {
  it('imports an Ed25519 SPKI key the engine rejects and verifies signatures with it', async () => {
    const subtle = createSubtleWithoutEd25519()
    installEd25519SubtleFallback(subtle)

    const key = await subtle.importKey('spki', spki, { name: 'Ed25519' }, true, ['verify'])

    expect(key.algorithm.name).toBe('Ed25519')
    expect(await subtle.verify({ name: 'Ed25519' }, key, signature, message)).toBe(true)
    expect(await subtle.verify('Ed25519', key, signature, new TextEncoder().encode('tampered'))).toBe(false)
    expect(await subtle.verify('Ed25519', key, signature.slice(1), message)).toBe(false)
  })

  it('exports the imported key in the formats it was given', async () => {
    const subtle = createSubtleWithoutEd25519()
    installEd25519SubtleFallback(subtle)

    const key = await subtle.importKey('raw', rawPublicKey, 'Ed25519', true, ['verify'])

    expect(new Uint8Array(await subtle.exportKey('spki', key))).toEqual(spki)
    expect(new Uint8Array(await subtle.exportKey('raw', key))).toEqual(rawPublicKey)
  })

  it('refuses to export a non-extractable key', async () => {
    const subtle = createSubtleWithoutEd25519()
    installEd25519SubtleFallback(subtle)

    const key = await subtle.importKey('spki', spki, 'Ed25519', false, ['verify'])

    await expect(subtle.exportKey('spki', key)).rejects.toThrow('Cannot export')
  })

  it('keeps the engine error for keys it cannot stand in for', async () => {
    const subtle = createSubtleWithoutEd25519()
    installEd25519SubtleFallback(subtle)

    await expect(subtle.importKey('spki', spki.slice(1), 'Ed25519', true, ['verify'])).rejects.toThrow(
      'Unrecognized name',
    )
    await expect(subtle.importKey('raw', rawPublicKey, 'Ed25519', true, ['sign'])).rejects.toThrow('Unrecognized name')
  })

  it('leaves other algorithms to the engine', async () => {
    const subtle = createSubtleWithoutEd25519()
    installEd25519SubtleFallback(subtle)
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    const ecdsaSpki = await crypto.subtle.exportKey('spki', pair.publicKey)
    const ecdsaSignature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, message)

    const key = await subtle.importKey('spki', ecdsaSpki, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify'])

    expect(await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, ecdsaSignature, message)).toBe(true)
    expect(new Uint8Array(await subtle.exportKey('spki', key))).toEqual(new Uint8Array(ecdsaSpki))
  })
})
