/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The codes the chat routes answer a refused org model call with, as `{ error: { code } }`. The
 * backend sends them and the app reads them, so both import this list.
 */
export const orgModelErrorCodes = [
  /** No access, or the model or its connection is turned off or removed. 404. */
  'ORG_MODEL_UNAVAILABLE',
  /** The model's connection speaks the other wire than this route. 502. */
  'ORG_MODEL_WRONG_API',
  /** The provider refused the key (401, 403), or the stored key can't be used. 502. */
  'ORG_MODEL_UPSTREAM_AUTH',
  /** The provider doesn't serve the model (404). 502. */
  'ORG_MODEL_UPSTREAM_NOT_FOUND',
  /** The provider redirected, or its address is private or internal. 502. */
  'ORG_MODEL_UPSTREAM_BLOCKED',
  /** The provider is limiting requests (429). 429. */
  'ORG_MODEL_RATE_LIMITED',
  /** The conversation is too long for the model. 422. */
  'ORG_MODEL_CONTEXT_LENGTH',
  /** The provider refused this request (any other 4xx), e.g. an attachment it won't take. 422. */
  'ORG_MODEL_UPSTREAM_REJECTED',
  /** The provider couldn't be reached, or the call was cut off before it answered. 502. */
  'ORG_MODEL_UPSTREAM_UNREACHABLE',
  /** The provider failed (5xx, or an error inside the stream). 502. */
  'ORG_MODEL_UPSTREAM_ERROR',
] as const

export type OrgModelErrorCode = (typeof orgModelErrorCodes)[number]

/**
 * The refusals only an org admin can fix: retrying can't help and the member can't change anything.
 * A request the provider rejects is the member's to change, and a provider that is down is worth a
 * retry, so neither is here.
 */
export const orgModelSetupErrorCodes: readonly OrgModelErrorCode[] = [
  'ORG_MODEL_WRONG_API',
  'ORG_MODEL_UPSTREAM_AUTH',
  'ORG_MODEL_UPSTREAM_NOT_FOUND',
  'ORG_MODEL_UPSTREAM_BLOCKED',
]
