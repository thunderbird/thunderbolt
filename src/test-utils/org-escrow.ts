/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import {
  mlkemCiphertextLength,
  orgEnvelopeAAD,
  orgEnvelopeLength,
  orgEnvelopeVersion,
  orgEscrowKeyVersion,
  orgEscrowSealHkdfInfo,
  p256RawPublicKeyLength,
} from '@shared/e2ee-types'
import {
  base64ToUint8Array,
  exportPublicKey,
  generateKeyPair,
  generateMlKemKeyPair,
  uint8ArrayToBase64,
} from '@/crypto/primitives'

export type OrgEscrowPrivateKey = { ecdhPrivateKey: CryptoKey; mlkemSecretKey: Uint8Array }

const ivLength = 12

/** A hybrid operator escrow keypair and its pin, in the layout `org-escrow-keygen` prints. */
export const generateOrgEscrowKeys = async (): Promise<{ pin: string; privateKey: OrgEscrowPrivateKey }> => {
  const ecdh = await generateKeyPair()
  const mlkem = generateMlKemKeyPair()
  const ecdhRaw = base64ToUint8Array(await exportPublicKey(ecdh.publicKey))
  return {
    pin: uint8ArrayToBase64(new Uint8Array([orgEscrowKeyVersion, ...ecdhRaw, ...mlkem.publicKey])),
    privateKey: { ecdhPrivateKey: ecdh.privateKey, mlkemSecretKey: mlkem.secretKey },
  }
}

/**
 * Open a 0x02 org escrow envelope and return the raw AK. The app never opens
 * these — production decryption is the offline operator tool — so the inverse
 * lives here, for tests only.
 */
export const openOrgEnvelope = async (
  envelopeBase64: string,
  { ecdhPrivateKey, mlkemSecretKey }: OrgEscrowPrivateKey,
  userId: string,
): Promise<Uint8Array> => {
  const envelope = base64ToUint8Array(envelopeBase64)
  if (envelope[0] !== orgEnvelopeVersion || envelope.length !== orgEnvelopeLength) {
    throw new Error('Not a 0x02 org escrow envelope')
  }

  const mlkemStart = 1 + p256RawPublicKeyLength
  const ivStart = mlkemStart + mlkemCiphertextLength
  const ephPubRaw = envelope.slice(1, mlkemStart)
  const mlkemCiphertext = envelope.slice(mlkemStart, ivStart)
  const iv = envelope.slice(ivStart, ivStart + ivLength)
  const sealed = envelope.slice(ivStart + ivLength)

  const ephemeralPublicKey = await crypto.subtle.importKey(
    'raw',
    ephPubRaw,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  )
  const ssEcdh = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: ephemeralPublicKey }, ecdhPrivateKey, 256),
  )
  const ssMlkem = ml_kem768.decapsulate(mlkemCiphertext, mlkemSecretKey)
  const hkdfKey = await crypto.subtle.importKey('raw', new Uint8Array([...ssEcdh, ...ssMlkem]), 'HKDF', false, [
    'deriveKey',
  ])
  const sealKey = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array([...ephPubRaw, ...mlkemCiphertext]),
      info: new TextEncoder().encode(orgEscrowSealHkdfInfo),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  )
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: orgEnvelopeAAD(userId) as BufferSource },
      sealKey,
      sealed as BufferSource,
    ),
  )
}
