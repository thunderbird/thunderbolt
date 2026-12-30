/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import { BlockedUrlError, type PinOptions, UnresolvableHostError, validateAndPin } from '@/utils/url-validation'
import { APIError } from 'better-auth'
import {
  deleteOrgSecret,
  OrgSecretNotFoundError,
  OrgSecretUrlMismatchError,
  putOrgSecret,
  readOrgSecretForUrl,
} from './secrets'
import type { OrgUpstreamDeps } from './upstream'
import { isLocalDevelopmentUrl, type OrgUrlOptions } from './url'

/* What the org resources that hold a key (provider connections, MCP servers) share when they save one. */

/** A 422 `ORG_INVALID_REQUEST`: a field this resource doesn't take, or a combination it refuses. */
export const orgInvalidRequest = () =>
  new APIError('UNPROCESSABLE_ENTITY', { message: 'Invalid request', code: 'ORG_INVALID_REQUEST' })

/** A 409 `ORG_SECRET_URL_CHANGED`: the URL changed, and the stored key may not follow it. */
export const orgSecretUrlChanged = () =>
  new APIError('CONFLICT', {
    message: 'The URL changed; enter the key again',
    code: 'ORG_SECRET_URL_CHANGED',
  })

/** The key bound to `url`, or a 409 `ORG_SECRET_URL_CHANGED` when it was rebound or cleared meanwhile. */
export const readOrgSecretForUrlOrConflict = async (database: QueryableDatabase, secretId: string, url: string) => {
  try {
    return await readOrgSecretForUrl(database, secretId, url)
  } catch (error) {
    if (error instanceof OrgSecretUrlMismatchError || error instanceof OrgSecretNotFoundError) {
      throw orgSecretUrlChanged()
    }
    throw error
  }
}

/**
 * Refuse a URL whose host resolves to a private address: a 400 `ORG_URL_BLOCKED`. Early feedback
 * only, since DNS can change: every call checks again. A host that doesn't resolve is let through.
 */
export const refuseBlockedOrgUrl = async (url: string, { dnsLookup }: OrgUpstreamDeps, pinOptions: PinOptions = {}) => {
  if (isLocalDevelopmentUrl(url)) {
    return
  }
  try {
    await validateAndPin(url, undefined, dnsLookup, pinOptions)
  } catch (error) {
    if (error instanceof BlockedUrlError) {
      throw new APIError('BAD_REQUEST', {
        message: pinOptions.allowPrivateNetwork
          ? 'The URL points at an address this server may not reach: a public one over plain http, or a loopback, link-local or other internal one'
          : 'The URL points at a private or internal address',
        code: 'ORG_URL_BLOCKED',
      })
    }
    if (!(error instanceof UnresolvableHostError)) {
      throw error
    }
  }
}

/** What an audit event records of a key: whether one is set, never its value or last 4. */
export const credentialState = (secretId: string | null) => (secretId ? 'set' : 'unset')

/** What a save does to the key: leave it, store a new one, or clear it. */
export type OrgSecretChange = { kind: 'keep' } | { kind: 'set'; value: string } | { kind: 'clear' }

/**
 * Apply `change` to the owner's key in the caller's transaction, bound to `url`, and return the
 * owner's new `secret_id`. Keeping a key whose owner moved is the caller's check, not this one's.
 * A key cleared meanwhile throws `ownerNotFound()`, the owner's own 404.
 */
export const writeOrgSecretChange = async (
  tx: QueryableDatabase,
  {
    secretId,
    change,
    url,
    skipsUrlRules,
    urlOptions,
    actorId,
    ownerNotFound,
  }: {
    secretId: string | null
    change: OrgSecretChange
    url: string
    /** Bind the key to `url` as it is stored, skipping the URL rules (see `putOrgSecret`). */
    skipsUrlRules?: boolean
    /** The URL form rules `url` is held to (see `putOrgSecret`). */
    urlOptions?: OrgUrlOptions
    actorId: string
    ownerNotFound: () => Error
  },
): Promise<string | null> => {
  if (change.kind === 'set') {
    try {
      return await putOrgSecret(tx, { secretId, value: change.value, url, skipsUrlRules, urlOptions, actorId })
    } catch (error) {
      throw error instanceof OrgSecretNotFoundError ? ownerNotFound() : error
    }
  }
  if (change.kind === 'clear') {
    if (secretId) {
      await deleteOrgSecret(tx, secretId)
    }
    return null
  }
  return secretId
}
