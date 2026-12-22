/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { spyOn } from 'bun:test'
import { KEY_X25519_HPKE_V1_FORMAT, Verifier, type VerifiedFacts } from '@tinfoilsh/verifier'
import type { TinfoilVerification } from '@/attestation/tinfoil'

/** Supply public verification facts without mocking the SDK's encrypted transport or private state. */
export const testTinfoilVerification = (
  facts: Partial<VerifiedFacts> = {},
  verifiedAt = new Date(),
): TinfoilVerification => {
  const report = {
    verifiedFacts: {
      hpkePublicKey: '11'.repeat(32),
      hpkePublicKeyFormat: KEY_X25519_HPKE_V1_FORMAT,
      tlsPublicKeyFP: '22'.repeat(32),
      cryptoMaterial: [],
      codeDigest: 'aa'.repeat(32),
      configRepo: 'tinfoilsh/confidential-inference-proxy',
      freshnessExpiresAt: new Date(Date.now() + 60_000),
      toJSON: () => ({ enclave_measurement: { platform: 'sev-snp', launch: '01'.repeat(48) } }),
      ...facts,
    },
    metadata: { verifiedAt },
    withHost: () => report,
    clone: () => testTinfoilVerification(report.verifiedFacts as VerifiedFacts, new Date(verifiedAt)),
  }
  return report as unknown as TinfoilVerification
}

/** Replace only document verification; the SDK still validates/binds keys and sends real EHBP. */
export const stubTinfoilVerifier = (verify: () => Promise<TinfoilVerification>) =>
  spyOn(Verifier, 'create').mockResolvedValue({
    checkPinVerifiability: () => {},
    verifyV3At: verify,
  } as unknown as Verifier)
