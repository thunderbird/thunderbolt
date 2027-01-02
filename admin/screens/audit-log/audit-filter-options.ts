/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { type AuditAction, auditActions } from '@shared/admin-api'
import { orgResourceTargetTypes } from '@shared/org-resources'

const actionGroupLabels = {
  auth: msg`Sign-in and sessions`,
  members: msg`Members`,
  linking: msg`Linking`,
  admission: msg`Invitations and domains`,
  groups: msg`Groups`,
  connections: msg`Connections`,
  provisioning: msg`Provisioning`,
  orgResources: msg`Organization resources`,
  personal: msg`Personal connections`,
  administration: msg`Administration`,
} satisfies Record<string, MessageDescriptor>

type ActionGroupId = keyof typeof actionGroupLabels

/** How the action filter groups actions, by the part of the id before the dot. */
const actionGroupByPrefix: Record<string, ActionGroupId> = {
  auth: 'auth',
  account: 'auth',
  member: 'members',
  link: 'linking',
  link_review: 'linking',
  invitation: 'admission',
  domain: 'admission',
  waitlist: 'admission',
  local_group: 'groups',
  connection: 'connections',
  scim_credential: 'connections',
  admission_policy: 'connections',
  scim: 'provisioning',
  org_policy: 'orgResources',
  org_connection: 'orgResources',
  org_mcp_server: 'orgResources',
  org_model: 'orgResources',
  org_skill: 'orgResources',
  org_agent: 'orgResources',
  org_resource_grant: 'orgResources',
  org_resource: 'orgResources',
  usage_limit: 'orgResources',
  usage_quota: 'orgResources',
  usage_request: 'orgResources',
  user_connection: 'personal',
  audit: 'administration',
  admin: 'administration',
  admin_api_key: 'administration',
}

export type AuditActionGroup = { id: ActionGroupId; label: MessageDescriptor; actions: AuditAction[] }

/** Every audit action, grouped for the action filter, in `auditActions` order. */
export const auditActionGroups: AuditActionGroup[] = Object.entries(actionGroupLabels).map(([id, label]) => ({
  id: id as ActionGroupId,
  label,
  actions: auditActions.filter((action) => actionGroupByPrefix[action.slice(0, action.indexOf('.'))] === id),
}))

/** The target types the target filter offers; each is labelled through `getAuditTargetLabel`. */
export const auditTargetTypes = [
  'user',
  'invitation',
  'link_review',
  'local_group',
  'identity_connection',
  'scim_credential',
  'scim_group',
  'org_domain',
  'organization',
  'mcp_server',
  'provider_connection',
  'integration',
  'device',
  'waitlist_request',
  'api_key',
  ...orgResourceTargetTypes,
] as const
