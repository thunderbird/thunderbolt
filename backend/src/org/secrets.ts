/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import type * as schema from '@/db/schema'
import { orgSecret } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { orgSecretLast4MinLength, type OrgSecretView } from '@shared/org-connections'
import { APIError } from 'better-auth'
import { and, eq, sql } from 'drizzle-orm'
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core'
import type { ErrorHandler } from 'elysia'
import { isStoredOrgUrl, validateOrgUrl } from './url'

/*
 * Write-only org keys. A key is stored in plaintext (no encryption yet), shown only as "set" and, from
 * 12 characters, its last 4, and read only for the URL it was saved for. Nothing here logs, and no error carries the
 * value or the URL.
 */

/** A root database or a transaction, typed so `returning` can name the one column it reads. */
type SecretWriter = Pick<PgDatabase<PgQueryResultHKT, typeof schema>, 'insert' | 'update'>

/** The shortest key accepted, so the last 4 shown are never most of the key. */
export const orgSecretMinLength = 8

/** A stored key was asked for a URL it isn't bound to. */
export class OrgSecretUrlMismatchError extends Error {
  constructor() {
    super('The org key is bound to a different URL')
    this.name = 'OrgSecretUrlMismatchError'
  }
}

/** The key's row is gone: its owner was removed, or the key cleared. */
export class OrgSecretNotFoundError extends Error {
  constructor() {
    super('The org key does not exist')
    this.name = 'OrgSecretNotFoundError'
  }
}

// Printable ASCII only: whitespace and control characters would let a key inject a header, and a
// non-ASCII key's length counts differently in JavaScript and Postgres.
const keyCharacters = /^[\x21-\x7e]+$/

/** The key rules `value` breaks: too short, or a character outside printable ASCII. Empty when it passes. */
export const orgSecretRuleViolations = (value: string): ('key_length' | 'key_characters')[] => [
  ...(value.length < orgSecretMinLength ? (['key_length'] as const) : []),
  ...(keyCharacters.test(value) ? [] : (['key_characters'] as const)),
]

/** The trimmed key, or a 422 `ORG_SECRET_INVALID` that never quotes it. */
const parseOrgSecretValue = (raw: string) => {
  const value = raw.trim()
  if (orgSecretRuleViolations(value).length > 0) {
    throw new APIError('UNPROCESSABLE_ENTITY', {
      code: 'ORG_SECRET_INVALID',
      message: `The key must be at least ${orgSecretMinLength} printable characters, with no spaces`,
    })
  }
  return value
}

/** The last 4 characters of a key, counted by code points as Postgres `length()` counts them. */
export const lastFour = (value: string) => [...value].slice(-4).join('')

/**
 * Store a key read from the deployment's env, bound to `url` exactly as given, with no key or URL
 * rules: the deployment already uses both. Runs in the caller's transaction and returns the secret id.
 */
export const importOrgSecret = async (tx: SecretWriter, { value, url }: { value: string; url: string }) => {
  const id = crypto.randomUUID()
  await tx
    .insert(orgSecret)
    .values({ id, orgId: getCurrentOrganizationId(), value, last4: lastFour(value), boundUrl: url, createdBy: null })
  return id
}

/**
 * Store a key bound to `url` (as entered), or replace the owner's key (`secretId`) in place. Runs in
 * the caller's transaction and returns the secret id. A bad key is a 422 `ORG_SECRET_INVALID`, and a
 * `secretId` with no row (cleared meanwhile) throws `OrgSecretNotFoundError`. `skipsUrlRules` binds the key
 * to a URL stored as it is, skipping the URL rules: a deployment connection's, imported from the env.
 */
export const putOrgSecret = async (
  tx: SecretWriter,
  input: { secretId: string | null; value: string; url: string; actorId: string; skipsUrlRules?: boolean },
): Promise<string> => {
  const value = parseOrgSecretValue(input.value)
  const fields = {
    value,
    last4: lastFour(value),
    boundUrl: input.skipsUrlRules ? input.url : validateOrgUrl(input.url),
  }
  const orgId = getCurrentOrganizationId()
  if (input.secretId) {
    const updated = await tx
      .update(orgSecret)
      .set(fields)
      .where(and(eq(orgSecret.id, input.secretId), eq(orgSecret.orgId, orgId)))
      .returning({ id: orgSecret.id })
    if (updated.length === 0) {
      throw new OrgSecretNotFoundError()
    }
    return input.secretId
  }
  const id = crypto.randomUUID()
  await tx.insert(orgSecret).values({ id, orgId, ...fields, createdBy: input.actorId })
  return id
}

/** Hard-delete a key: stored keys are not kept once cleared, and the audit log keeps the history. */
export const deleteOrgSecret = async (tx: QueryableDatabase, secretId: string) => {
  await tx.delete(orgSecret).where(and(eq(orgSecret.id, secretId), eq(orgSecret.orgId, getCurrentOrganizationId())))
}

/**
 * What the admin API shows of a key. Takes the last 4 and the length only, so a view can't carry the value. A
 * key shorter than `orgSecretLast4MinLength` shows only that it is set.
 */
export const toOrgSecretView = (secret: { last4: string; length: number } | null): OrgSecretView =>
  secret ? { set: true, last4: secret.length >= orgSecretLast4MinLength ? secret.last4 : null } : { set: false }

/** The view columns of a joined key: its last 4 and its length in characters, never its value. */
export const orgSecretViewColumns = {
  last4: orgSecret.last4,
  keyLength: sql<number | null>`char_length(${orgSecret.value})`.mapWith(Number),
}

/** The view of a key selected through `orgSecretViewColumns`. */
export const toJoinedOrgSecretView = ({ last4, keyLength }: { last4: string | null; keyLength: number | null }) =>
  toOrgSecretView(last4 === null || keyLength === null ? null : { last4, length: keyLength })

/**
 * The key's value, only for the URL it is bound to (see `isStoredOrgUrl`: the exact stored string matches even
 * when it fails the URL rules, as an imported one may). Throws `OrgSecretUrlMismatchError` for any other URL and
 * `OrgSecretNotFoundError` when the key is gone.
 *
 * The match is against the owner's stored URL, so the caller passes that URL and builds the
 * outbound request from the same string, never from member input.
 */
export const readOrgSecretForUrl = async (database: QueryableDatabase, secretId: string, url: string) => {
  const [secret] = await database
    .select({ value: orgSecret.value, boundUrl: orgSecret.boundUrl })
    .from(orgSecret)
    .where(and(eq(orgSecret.id, secretId), eq(orgSecret.orgId, getCurrentOrganizationId())))
  if (!secret) {
    throw new OrgSecretNotFoundError()
  }
  if (!isStoredOrgUrl(url, secret.boundUrl)) {
    throw new OrgSecretUrlMismatchError()
  }
  return secret.value
}

/**
 * Answers a body that fails validation or parsing with a bare 422 `ORG_INVALID_REQUEST`. Elysia's
 * default validation answer echoes the body, and a parse error's cause quotes it, key included. So
 * every route group that accepts a key passes this to `createAdminRoutes`, which runs it before any
 * other error handler, so the body is neither answered nor logged.
 */
export const sanitizeOrgSecretRequestError: ErrorHandler = ({ code, set }) => {
  if (code === 'VALIDATION' || code === 'PARSE') {
    set.status = 422
    return { code: 'ORG_INVALID_REQUEST' }
  }
}
