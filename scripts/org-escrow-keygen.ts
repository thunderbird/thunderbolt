#!/usr/bin/env bun

/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Org Escrow Keygen (THU-804 POC)
 *
 * Generates the operator-held HYBRID escrow keypair for enterprise key escrow:
 * an ECDH P-256 pair and an ML-KEM-768 pair, so an escrowed Account Key stays
 * safe unless both are broken. Each side travels as ONE versioned string, so a
 * mismatched pair cannot be configured:
 *
 * - public (the escrow PIN): base64 `[0x02][P-256 raw 65B][ML-KEM-768 public 1184B]`.
 *   It goes into the CLIENT build as `VITE_ORG_ESCROW_PUBLIC_KEY`, not onto the
 *   app server (THU-866 — a server that could choose the wrap target could
 *   escrow every account to itself).
 * - private: base64 `[0x02][ML-KEM-768 secret 2400B][P-256 PKCS8]`. It must be
 *   stored OFFLINE by the operator and is consumed only by
 *   scripts/org-escrow-decrypt.ts. Never imported by the running app.
 *
 * Usage:
 *   bun scripts/org-escrow-keygen.ts           # human-readable output
 *   bun scripts/org-escrow-keygen.ts --json    # { publicKey, privateKey, fingerprint }
 */

import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import { orgEscrowKeyVersion } from '../shared/e2ee-types'

export type EscrowKeypair = {
  /** Base64 hybrid escrow pin — the VITE_ORG_ESCROW_PUBLIC_KEY value. */
  publicKey: string
  /** Base64 hybrid private key — operator-held, offline only. */
  privateKey: string
  /** base64(SHA-256(pin bytes)) — operator bookkeeping only; nothing stores or checks it. */
  fingerprint: string
}

/** Base64 of `bytes`, read through a view so no unzeroed copy of a secret is left behind. */
const toBase64 = (bytes: Uint8Array): string =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')

/**
 * Generate a hybrid operator escrow keypair: ECDH P-256 (`deriveBits`) plus
 * ML-KEM-768, each side packed behind the `orgEscrowKeyVersion` byte.
 */
export const generateEscrowKeypair = async (): Promise<EscrowKeypair> => {
  const ecdh = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
  const ecdhPublicRaw = new Uint8Array(await crypto.subtle.exportKey('raw', ecdh.publicKey))
  const ecdhPrivatePkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', ecdh.privateKey))
  const mlkem = ml_kem768.keygen()

  const pin = new Uint8Array([orgEscrowKeyVersion, ...ecdhPublicRaw, ...mlkem.publicKey])
  const privateBlob = new Uint8Array([orgEscrowKeyVersion, ...mlkem.secretKey, ...ecdhPrivatePkcs8])
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', pin as BufferSource))
  try {
    return {
      publicKey: toBase64(pin),
      privateKey: toBase64(privateBlob),
      fingerprint: toBase64(digest),
    }
  } finally {
    mlkem.secretKey.fill(0)
    ecdhPrivatePkcs8.fill(0)
    privateBlob.fill(0)
  }
}

const main = async (): Promise<void> => {
  const json = process.argv.includes('--json')
  const keypair = await generateEscrowKeypair()

  if (json) {
    console.log(JSON.stringify(keypair))
    return
  }

  console.log('Org escrow keypair generated (hybrid ECDH P-256 + ML-KEM-768).\n')
  console.log('Public key — pin this in the CLIENT build (never on the server):')
  console.log(`  VITE_ORG_ESCROW_PUBLIC_KEY=${keypair.publicKey}\n`)
  console.log('The server only needs ORG_ESCROW_ENABLED=true; it holds no escrow key.\n')
  console.log('Fingerprint (base64 SHA-256 of the public key, for your own records):')
  console.log(`  ${keypair.fingerprint}\n`)
  console.log('Private key (base64, both halves in one string):')
  console.log(`  ${keypair.privateKey}\n`)
  console.log('⚠️  WARNING: Store the private key OFFLINE (e.g. printed + safe, or an')
  console.log('   air-gapped password manager). NEVER place it on the app server or in')
  console.log('   its environment — anyone holding it can decrypt every escrowed account.')
  console.log('   It is consumed only by scripts/org-escrow-decrypt.ts, run out of band.')
}

if (import.meta.main) {
  await main()
}
