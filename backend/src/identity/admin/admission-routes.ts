/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { adminPageSize } from '@shared/admin-api'
import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { resolveEmailLocale } from '@/emails/i18n'
import { getSettings } from '@/config/settings'
import { APIError } from 'better-auth'
import { t } from 'elysia'
import { createAdminRoutes } from '../admin-macro'
import {
  addOrgDomain,
  claimOrgDomain,
  removeOrgDomain,
  setDomainEnrollment,
  unclaimOrgDomain,
  verifyOrgDomain,
} from '../domains'
import { applyReviewedInvitation, createInvitation, revokeInvitation } from '../invitations/invitations'
import { isSsoAuthMode } from '../sso-connections'
import { getDomain, listDomains, listInvitations, toInvitationViews } from './admission'
import { pageQuery } from './pagination'
import { auditRefusals, timestampCursor } from './route-helpers'

const id = t.String({ maxLength: 255 })
const domainParams = t.Object({ domainId: id })

/**
 * SSO sign-in only mounts in oidc or saml mode. A claim in consumer mode would close the domain to
 * every local way in with no SSO to send people to.
 */
const assertSsoMode = () => {
  if (!isSsoAuthMode(getSettings())) {
    throw new APIError('CONFLICT', {
      message: 'Claiming a domain needs the server to run in an SSO auth mode',
      code: 'SSO_MODE_REQUIRED',
    })
  }
}

/**
 * Native admission: invitations and org domains. The invitation and enrollment services record
 * their own refusals; the claim and removal routes record theirs here.
 */
export const createAdmissionAdminRoutes = (auth: Auth, database: typeof DbType) =>
  createAdminRoutes('admission-admin-routes', auth, database)
    .get(
      '/admin/invitations',
      ({ query }) =>
        listInvitations(database, {
          status: query.status ?? 'pending',
          q: query.q,
          expired: query.expired,
          after: timestampCursor(query.cursor),
          limit: query.limit ?? adminPageSize,
        }),
      {
        query: t.Object({
          ...pageQuery,
          status: t.Optional(
            t.Union([t.Literal('pending'), t.Literal('in_review'), t.Literal('accepted'), t.Literal('revoked')]),
          ),
          q: t.Optional(t.String({ minLength: 1, maxLength: 200 })),
          expired: t.Optional(t.Boolean()),
        }),
      },
    )
    .post(
      '/admin/invitations',
      async ({ body, user, request }) => {
        const created = await createInvitation(database, {
          email: body.email,
          idpOverride: body.idpOverride,
          invitedBy: user.id,
          // The email goes out in the inviting admin's language.
          locale: resolveEmailLocale(request.headers.get('X-App-Language')),
          name: body.name,
          localGroupIds: body.groupIds,
        })
        const [view] = await toInvitationViews(database, [created])
        return view
      },
      {
        body: t.Object({
          email: t.String({ format: 'email', maxLength: 320 }),
          idpOverride: t.Optional(t.Boolean()),
          name: t.Optional(t.String({ maxLength: 200 })),
          groupIds: t.Optional(t.Array(id, { maxItems: 100 })),
        }),
      },
    )
    .post(
      '/admin/invitations/:invitationId/apply',
      async ({ params, user, set }) => {
        await applyReviewedInvitation(
          { adapter: (await auth.$context).adapter, database },
          { invitationId: params.invitationId, actorId: user.id },
        )
        set.status = 204
      },
      { params: t.Object({ invitationId: id }) },
    )
    // Revokes a pending invitation, and dismisses one waiting in review.
    .post(
      '/admin/invitations/:invitationId/revoke',
      async ({ params, user, set }) => {
        await revokeInvitation(database, { invitationId: params.invitationId, revokedBy: user.id })
        set.status = 204
      },
      { params: t.Object({ invitationId: id }) },
    )
    .get('/admin/domains', async () => ({ items: await listDomains(database) }))
    .post(
      '/admin/domains',
      async ({ body, user }) => getDomain(database, (await addOrgDomain(database, { ...body, actorId: user.id })).id),
      { body: t.Object({ domain: t.String({ minLength: 1, maxLength: 253 }) }) },
    )
    .post(
      '/admin/domains/:domainId/verify',
      async ({ params, user }) => {
        await verifyOrgDomain(database, { domainId: params.domainId, actorId: user.id })
        return getDomain(database, params.domainId)
      },
      { params: domainParams },
    )
    .put(
      '/admin/domains/:domainId/enrollment',
      async ({ params, body, user }) => {
        await setDomainEnrollment(database, { domainId: params.domainId, enabled: body.enabled, actorId: user.id })
        return getDomain(database, params.domainId)
      },
      { params: domainParams, body: t.Object({ enabled: t.Boolean() }) },
    )
    .put(
      '/admin/domains/:domainId/claim',
      async ({ params, body, user }) => {
        await auditRefusals(
          database,
          { action: 'domain.claimed', actorId: user.id, target: { type: 'org_domain', id: params.domainId } },
          async () => {
            assertSsoMode()
            return claimOrgDomain(database, { domainId: params.domainId, ...body, actorId: user.id })
          },
        )
        return getDomain(database, params.domainId)
      },
      { params: domainParams, body: t.Object({ identityConnectionId: id }) },
    )
    .delete(
      '/admin/domains/:domainId/claim',
      async ({ params, user }) => {
        await unclaimOrgDomain(database, { domainId: params.domainId, actorId: user.id })
        return getDomain(database, params.domainId)
      },
      { params: domainParams },
    )
    .delete(
      '/admin/domains/:domainId',
      async ({ params, user, set }) => {
        await auditRefusals(
          database,
          { action: 'domain.removed', actorId: user.id, target: { type: 'org_domain', id: params.domainId } },
          () => removeOrgDomain(database, { domainId: params.domainId, actorId: user.id }),
        )
        set.status = 204
      },
      { params: domainParams },
    )
