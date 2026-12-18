/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { clearSettingsCache } from '@/config/settings'
import { testSecretsEncryptionKey } from '@/test-utils/settings'
import { afterEach, describe, expect, it } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { getCurrentKeyId, isSealed, openSecret, sealSecret } from './secret-box'

const newKey = () => randomBytes(32).toString('base64')

/** Points the settings at these keys; `afterEach` restores the test environment's. */
const useKeys = (encryptionKey: string, decryptionKeys: string[] = []) => {
  process.env.SECRETS_ENCRYPTION_KEY = encryptionKey
  process.env.SECRETS_DECRYPTION_KEYS = decryptionKeys.join(',')
  clearSettingsCache()
}

/** Replaces the last envelope part (the base64url payload) with the result of `edit`. */
const withPayload = (sealed: string, edit: (bytes: Buffer) => void) => {
  const [, tag, kid, payload] = sealed.split('$')
  const bytes = Buffer.from(payload, 'base64url')
  edit(bytes)
  return `$${tag}$${kid}$${bytes.toString('base64url')}`
}

/** Sealed once under the test key; a library change that alters ML-KEM or HKDF output breaks this. */
const fixtureEnvelope =
  '$tbs1$22a725dd$5NV1A5N8wm68--Xq-gBz7l4V_LcJWz-xRyRKUQkPNnCUsBCl8hbRXx3lZnIKrQVqakEnk3xf11fb1ZG7yRSz0sT5dYFzfNMFj_m-96RMXJWQjxZIZBUul1OMzMIOjVQORC1TXFzcJd4HspDLKDJ_HqRRZhZnEymbKruGLm9HrBwJ1WYtnNvQH781NSfjyXWvC-yPzAcbdWkkY7WFH-xBQocDnVn0jJvmWmozSBn8bzi7oZIjUf5hRZSClr6udDdXD6hz_x3NEwq3JU50fN_z0b_wsH149TwqJzLQXhiTuKSUYNMmtkBFDNqKhIllfOAPVIM3x9MxK6ZUljBWPw4o1sjoTyR5M2sqhTGKg5hTxpxM9PDCYCn412IHY0fuklYTi2evzg03wihqUsHCRspxZzq1ljPsx5qH7_kEj8KXsSLjmhewbxano0itQM-m-HcGbszMFeVgZlGJ7J9H4uicP03bzyVygaCTO2gGh6AcRNo8darJDD9sISA5UMgDmF48KtQFatB0cqmfDarvb_JNEv7Ij5UjodTG4aGao7zBDVux4SiFGF9WvVJ8MFeGEk1DIkAc1zKp8AX_P--6g8-Oc4XG_0jjLzL-AfiMgo1bDwP1b122rBTl74emQdnFo0cSccE2zdM5uadJHLwEF18_9Ky0M2pYcqdK6tdoNZb72_qwJUP2Mgo2PUu8mNMe5aqOc8m3wlyE2AgmrGGd44WdI2VY0AuKB0WgY43x6T-zVNPqKNaf7-QBaLuVCao_-3s8KYP2jZvQmJ5R4ZiUCeaZe9FPeP8yV7wLEAnDEQRSif0mrNsaAOBKFI-rhtMPpT4oOEdsKx2lydU1H0SNn1IPKb7KMtvu5IYuAK9RBKoNLaiPOOt3n7G99nWPssFjKa6R5r9NwRuTl8zvKq51HfWDF7CpDaZ0Bzl7JONCnKgqA0j2gq7tZ__jMm6s8NwJWi7OIuhMAAkG-t4uWfbX28l6ClPGFobm7ou98fi-Hsf9TcuuhHi0FBMMURZUgduoekkOV0tI-IJQid-_rM1RImVT1teQ31zf50DXCFTmlNSFACj6ys3jes63_Mc0PrCJIw55NfaJA6jo9sj9Jot7BYWOb9kfogyuzfBommCBujpvI4zgSLB4Aau2CeJT4tNK3QAsCvvc7rOYLY5__rV16j1zBOrvuIS2F28pKgVRyUMFvRovJc7MJlxv_Dw6GbgeV1AbGu01tRsfCfhzBly2CfpyE0hgTjQpYDnd6raisIEIMwOZtQqGy9VDGAm3QARxdI1M-vT3ytGepCwoWKAAhl2Wo2aq-_0KZSMJ3XBlbjMihzohieawTMs5FDp06lBhh7BH7cPjynf4gVgCBBgKhJ5_hPkCr92mtXr2HCxsjfzOIxwb32JrRqJfawHO-No3XFlkaDKZwTrFwnQ039zERXZBNqsL6sx5KlWiKFzW8ZL-mmVh9rxkJnTNemUIlqjE2JTrDHBC-S8m3mQ-3_YXWv3eyUYxoOs'

describe('secret-box', () => {
  afterEach(() => {
    process.env.SECRETS_ENCRYPTION_KEY = testSecretsEncryptionKey
    delete process.env.SECRETS_DECRYPTION_KEYS
    clearSettingsCache()
  })

  it('round-trips a value, including empty and non-ASCII', () => {
    for (const value of ['sk-live-abc123', '', 'päss wörd 🔑']) {
      const sealed = sealSecret(value)
      expect(isSealed(sealed)).toBe(true)
      expect(openSecret(sealed)).toBe(value)
    }
  })

  it('does not carry the plaintext in the envelope', () => {
    expect(sealSecret('sk-live-abc123')).not.toContain('sk-live-abc123')
  })

  it('seals the same value to a different envelope each time', () => {
    expect(sealSecret('same')).not.toBe(sealSecret('same'))
  })

  it('prefixes the envelope with the current key id', () => {
    expect(getCurrentKeyId()).toMatch(/^[0-9a-f]{8}$/)
    expect(sealSecret('x').startsWith(`$tbs1$${getCurrentKeyId()}$`)).toBe(true)
  })

  it('passes plaintext through unchanged', () => {
    expect(openSecret('plain-api-key')).toBe('plain-api-key')
    expect(openSecret('{"clientSecret":"s"}')).toBe('{"clientSecret":"s"}')
    expect(isSealed('plain-api-key')).toBe(false)
  })

  it('throws on a tampered AES part without quoting the value', () => {
    const tampered = withPayload(sealSecret('very-secret-value'), (bytes) => {
      bytes[bytes.length - 20] ^= 1
    })
    expect(() => openSecret(tampered)).toThrow('failed authentication')
    expect(() => openSecret(tampered)).not.toThrow('very-secret-value')
  })

  it('throws on a tampered KEM part without quoting the value', () => {
    const tampered = withPayload(sealSecret('very-secret-value'), (bytes) => {
      bytes[10] ^= 1
    })
    expect(() => openSecret(tampered)).toThrow('failed authentication')
    expect(() => openSecret(tampered)).not.toThrow('very-secret-value')
  })

  it('throws on a truncated envelope', () => {
    const [, tag, kid] = sealSecret('x').split('$')
    expect(() => openSecret(`$${tag}$${kid}$AAAA`)).toThrow('truncated')
  })

  it('throws on a damaged envelope instead of reading it as plaintext', () => {
    const sealed = sealSecret('x')
    expect(() => openSecret(`${sealed}\n`)).toThrow('malformed')
    expect(() => openSecret('$tbs1$NOTAKID0$AAAA')).toThrow('malformed')
  })

  it('throws naming the key id when the key is not in the keyring', () => {
    const sealed = sealSecret('x')
    const kid = getCurrentKeyId()
    useKeys(newKey())
    expect(() => openSecret(sealed)).toThrow(kid)
  })

  it('opens a value sealed under a decryption-only key', () => {
    const retired = newKey()
    useKeys(retired)
    const sealed = sealSecret('rotate-me')
    const retiredKid = getCurrentKeyId()

    useKeys(newKey(), [retired])
    expect(getCurrentKeyId()).not.toBe(retiredKid)
    expect(openSecret(sealed)).toBe('rotate-me')
    expect(sealSecret('new').startsWith(`$tbs1$${getCurrentKeyId()}$`)).toBe(true)
  })

  it('still opens the committed fixture envelope', () => {
    expect(openSecret(fixtureEnvelope)).toBe('fixture-secret-value')
  })
})
