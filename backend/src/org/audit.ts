/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType } from '@/db/client'
import { createAuditBudget, recordFailedAttempt } from '@/identity/audit/write'
import type { OrgResourceTargetType } from '@shared/org-resources'

/** Refusals of a member at use (inference, proxy, agent) recorded per caller per hour; past it, the refusal still goes out. */
export const orgResourceDenialAuditBudget = { max: 10, durationSecs: 60 * 60 }

/** Why a member was refused an org resource at use. */
export type OrgResourceDenialReason = 'NO_ACCESS' | 'NOT_GRANTED' | 'DISABLED' | 'DELETED' | 'SECRET_URL_MISMATCH'

export type OrgResourceDenial = {
  /** Pass the session user: `isAnonymous` is required so no caller forgets it. */
  actor: { id: string; isAnonymous: boolean | null | undefined }
  target: { type: OrgResourceTargetType; id: string }
  reason: OrgResourceDenialReason
}

/**
 * The recorder of members refused an org resource at use, as `org_resource.access_denied`. Build it
 * once per database, where the routes are built: its budget is a rate limiter with its own sweep. It
 * writes on the root database, outside the refused work's transaction, within a per-caller budget so a
 * member can't grow the log at will. An anonymous caller writes nothing: they aren't members, and each
 * anonymous sign-in is a new user a per-user budget can't bound.
 */
export const createOrgResourceDenialRecorder = (database: typeof DbType) => {
  const mayRecord = createAuditBudget(database, 'audit-org-resource-denied', orgResourceDenialAuditBudget)
  return async ({ actor, target, reason }: OrgResourceDenial) => {
    if (actor.isAnonymous || !(await mayRecord(`user:${actor.id}`))) {
      return
    }
    await recordFailedAttempt(database, {
      action: 'org_resource.access_denied',
      outcome: 'denied',
      reason,
      actor: { type: 'user', id: actor.id },
      target,
    })
  }
}
