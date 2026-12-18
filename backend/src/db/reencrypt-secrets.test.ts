/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import * as settingsModule from '@/config/settings'
import { orgSecret, ssoProvider } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import * as secretBox from '@/lib/secret-box'
import { getCurrentKeyId, isSealed, openSecret } from '@/lib/secret-box'
import { createTestDb } from '@/test-utils/db'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { reencryptStoredSecrets } from './reencrypt-secrets'

const log = { info: () => {} }
const key = 'sk-test-0123456789abcd'
const oidcConfig = JSON.stringify({ clientId: 'c', clientSecret: 'client-secret-value' })
const rotatedKey = Buffer.alloc(32, 7).toString('base64')

describe('reencryptStoredSecrets', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>
  const spies: { mockRestore: () => void }[] = []

  const insertPlainSecret = (id: string, value = key) =>
    db.execute(
      sql`insert into org_secret (id, org_id, value, last4, bound_url) values (${id}, ${getCurrentOrganizationId()}, ${value}, 'abcd', 'https://api.openai.com/v1')`,
    )
  const insertPlainProvider = (id: string, config: string | null = oidcConfig) =>
    db.execute(
      sql`insert into sso_provider (id, issuer, domain, provider_id, oidc_config) values (${id}, 'https://idp.test', ${`${id}.test`}, ${id}, ${config})`,
    )
  const rawSecret = async (id: string) => {
    const [row] = await db
      .select({ value: sql<string>`${orgSecret.value}` })
      .from(orgSecret)
      .where(eq(orgSecret.id, id))
    return row
  }
  const rawProvider = async (id: string) => {
    const [row] = await db
      .select({ value: sql<string | null>`${ssoProvider.oidcConfig}` })
      .from(ssoProvider)
      .where(eq(ssoProvider.id, id))
    return row.value
  }
  /** Runs `body` with `rotatedKey` as the sealing key and the test key retired (or dropped). */
  const withRotatedKey = async (keepOld: boolean, body: () => Promise<void>) => {
    const real = settingsModule.getSettings()
    const spy = spyOn(settingsModule, 'getSettings').mockReturnValue({
      ...real,
      secretsEncryptionKey: rotatedKey,
      secretsDecryptionKeys: keepOld ? [real.secretsEncryptionKey] : [],
    })
    try {
      await body()
    } finally {
      spy.mockRestore()
    }
  }

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
  })

  afterEach(async () => {
    spies.splice(0).forEach((spy) => spy.mockRestore())
    await cleanup()
  })

  it('seals plaintext in both columns', async () => {
    await insertPlainSecret('s1')
    await insertPlainProvider('p1')
    await insertPlainProvider('p-null', null)

    await reencryptStoredSecrets(db, log)

    const secret = await rawSecret('s1')
    expect(isSealed(secret.value)).toBe(true)
    expect(openSecret(secret.value)).toBe(key)
    const provider = await rawProvider('p1')
    expect(isSealed(provider!)).toBe(true)
    expect(openSecret(provider!)).toBe(oidcConfig)
    expect(await rawProvider('p-null')).toBeNull()
  })

  it('names the row, never the value, when a row cannot be opened', async () => {
    await insertPlainSecret('s-bad', '$tbs1$00000000$AAAA')

    const failure = await reencryptStoredSecrets(db, log).catch((error: Error) => error)

    expect((failure as Error).message).toContain('org_secret.value row s-bad')
    expect((failure as Error).message).toContain('00000000')
    expect((failure as Error).message).not.toContain('AAAA')
  })

  it('names the row, never the value, when a write fails', async () => {
    await insertPlainSecret('s1')
    // Postgres rejects a NUL byte in text, so the update fails with the old value among its parameters.
    spies.push(spyOn(secretBox, 'sealSecret').mockReturnValue('sealed\u0000'))

    const failure = (await reencryptStoredSecrets(db, log).catch((error: Error) => error)) as Error

    expect(failure.message).toContain('org_secret.value row s1')
    expect(failure.message).not.toContain(key)
    expect(failure.cause).toBeUndefined()
  })

  it('moves values from a retired key to the current one', async () => {
    await insertPlainSecret('s1')
    await insertPlainProvider('p1')
    await reencryptStoredSecrets(db, log)
    const oldKid = getCurrentKeyId()

    await withRotatedKey(true, async () => {
      await reencryptStoredSecrets(db, log)
      expect(getCurrentKeyId()).not.toBe(oldKid)
      expect((await rawSecret('s1')).value.startsWith(secretBox.envelopePrefixFor(getCurrentKeyId()))).toBe(true)
      expect((await rawProvider('p1'))!.startsWith(secretBox.envelopePrefixFor(getCurrentKeyId()))).toBe(true)
      expect(openSecret((await rawSecret('s1')).value)).toBe(key)
    })
  })

  it('throws naming the column and key id when a value is under a key that is gone', async () => {
    await insertPlainProvider('p1')
    await reencryptStoredSecrets(db, log)
    const oldKid = getCurrentKeyId()

    await withRotatedKey(false, async () => {
      const error = (await reencryptStoredSecrets(db, log).catch((e: Error) => e)) as Error
      expect(error.message).toContain('sso_provider.oidc_config')
      expect(error.message).toContain(oldKid)
      expect(error.message).not.toContain('client-secret-value')
    })
  })

  it('skips a row changed between the read and the write', async () => {
    await insertPlainSecret('s1')
    const seal = secretBox.sealSecret
    spies.push(
      spyOn(secretBox, 'sealSecret').mockImplementation((plaintext) => {
        // The concurrent edit is queued ahead of the sweep's write (`then` starts Drizzle's lazy query).
        void db.execute(sql`update org_secret set value = 'sk-edited-meanwhile-0000' where id = 's1'`).then()
        return seal(plaintext)
      }),
    )

    await reencryptStoredSecrets(db, log)

    expect((await rawSecret('s1')).value).toBe('sk-edited-meanwhile-0000')
  })

  it('does nothing on a second run', async () => {
    await insertPlainSecret('s1')
    await insertPlainProvider('p1')
    await reencryptStoredSecrets(db, log)
    const before = [(await rawSecret('s1')).value, await rawProvider('p1')]

    await reencryptStoredSecrets(db, log)

    expect([(await rawSecret('s1')).value, await rawProvider('p1')]).toEqual(before)
  })
})
