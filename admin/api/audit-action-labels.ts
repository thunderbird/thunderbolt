/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { isAuditAction, type AuditAction } from '@shared/admin-api'

/** A label for every audit action. Keyed on the shared list, so a new backend action fails tsc until it has one. */
export const auditActionLabels: Record<AuditAction, MessageDescriptor> = {
  'auth.sign_in': msg`Signed in`,
  'auth.sign_out': msg`Signed out`,
  'auth.session_revoked': msg`Session revoked`,
  'auth.session_expired': msg`Session expired`,
  'account.deleted': msg`Account deleted`,
  'member.admitted': msg`Member admitted`,
  'member.source_added': msg`Membership source added`,
  'member.source_suspended': msg`Membership source suspended`,
  'member.source_removed': msg`Membership source removed`,
  'member.blocked': msg`Member blocked`,
  'member.unblocked': msg`Member unblocked`,
  'member.updated': msg`Member updated`,
  'member.role_granted': msg`Role granted`,
  'member.role_revoked': msg`Role revoked`,
  'member.bootstrap_admin_granted': msg`Bootstrap admin granted`,
  'member.purged': msg`Member permanently deleted`,
  'link.created': msg`Identity provider link created`,
  'link.detached': msg`Identity provider link detached`,
  'link_review.created': msg`Link review opened`,
  'link_review.approved': msg`Link review approved`,
  'link_review.rejected': msg`Link review rejected`,
  'invitation.created': msg`Invitation sent`,
  'invitation.accepted': msg`Invitation accepted`,
  'invitation.revoked': msg`Invitation revoked`,
  'invitation.override_used': msg`Identity provider override used`,
  'waitlist.approved': msg`Waitlist request approved`,
  'waitlist.removed': msg`Waitlist request removed`,
  'invitation.held_for_review': msg`Invitation held for review`,
  'domain.added': msg`Domain added`,
  'domain.verified': msg`Domain verified`,
  'domain.removed': msg`Domain removed`,
  'domain.claimed': msg`Domain claimed`,
  'domain.unclaimed': msg`Domain released`,
  'local_group.created': msg`Group created`,
  'local_group.updated': msg`Group updated`,
  'local_group.deleted': msg`Group deleted`,
  'local_group.member_added': msg`Group member added`,
  'local_group.member_removed': msg`Group member removed`,
  'connection.created': msg`Connection created`,
  'connection.updated': msg`Connection updated`,
  'connection.retiring': msg`Connection retiring`,
  'connection.retired': msg`Connection retired`,
  'scim_credential.issued': msg`SCIM credential issued`,
  'scim_credential.rotated': msg`SCIM credential rotated`,
  'scim_credential.revoked': msg`SCIM credential revoked`,
  'admission_policy.updated': msg`Admission policy updated`,
  'scim.user_created': msg`SCIM user created`,
  'scim.user_updated': msg`SCIM user updated`,
  'scim.user_deactivated': msg`SCIM user deactivated`,
  'scim.user_reactivated': msg`SCIM user reactivated`,
  'scim.user_deleted': msg`SCIM user deleted`,
  'scim.group_created': msg`SCIM group created`,
  'scim.group_updated': msg`SCIM group updated`,
  'scim.group_deleted': msg`SCIM group deleted`,
  'scim.group_members_changed': msg`SCIM group members changed`,
  'scim.request': msg`SCIM request`,
  'user_connection.added': msg`Personal connection added`,
  'user_connection.updated': msg`Personal connection updated`,
  'user_connection.removed': msg`Personal connection removed`,
  'user_connection.credential_replaced': msg`Personal connection credential replaced`,
  'org_policy.updated': msg`Policy updated`,
  'org_connection.created': msg`Organization provider connection added`,
  'org_connection.updated': msg`Organization provider connection updated`,
  'org_connection.deleted': msg`Organization provider connection deleted`,
  'org_connection.imported': msg`Organization provider connection imported`,
  'org_mcp_server.created': msg`Organization MCP server added`,
  'org_mcp_server.updated': msg`Organization MCP server updated`,
  'org_mcp_server.deleted': msg`Organization MCP server deleted`,
  'org_model.created': msg`Model added`,
  'org_model.updated': msg`Model updated`,
  'org_model.deleted': msg`Model deleted`,
  'org_skill.created': msg`Skill added`,
  'org_skill.updated': msg`Skill updated`,
  'org_skill.deleted': msg`Skill deleted`,
  'org_agent.created': msg`Agent added`,
  'org_agent.updated': msg`Agent updated`,
  'org_agent.deleted': msg`Agent deleted`,
  'org_resource_grant.created': msg`Agent access granted`,
  'org_resource_grant.deleted': msg`Agent access removed`,
  'org_resource.access_denied': msg`Resource access denied`,
  'audit.read_bulk': msg`Audit log read in bulk`,
  'audit.exported': msg`Audit log exported`,
  'admin.access_denied': msg`Admin access denied`,
  'admin_api_key.issued': msg`Admin API key issued`,
  'admin_api_key.revoked': msg`Admin API key revoked`,
}

/** The label for an action, or null for one this build doesn't know (show the raw id then). */
export const getAuditActionLabel = (action: string): MessageDescriptor | null =>
  isAuditAction(action) ? auditActionLabels[action] : null

/**
 * Labels for the target types the backend records. The column is free text, so this covers the
 * known ones and `getAuditTargetLabel` returns null for the rest (show the raw type then).
 */
const auditTargetLabels = {
  user: msg`Person`,
  device: msg`Device`,
  invitation: msg`Invitation`,
  waitlist_request: msg`Waitlist request`,
  link_review: msg`Link review`,
  local_group: msg`Group`,
  identity_connection: msg`Identity provider`,
  org_domain: msg`Domain`,
  organization: msg`Organization`,
  scim_credential: msg`SCIM credential`,
  scim_group: msg`SCIM group`,
  scim_user: msg`SCIM user`,
  mcp_server: msg`MCP server`,
  provider_connection: msg`Provider connection`,
  integration: msg`Integration`,
  api_key: msg`API key`,
  org_connection: msg`Organization provider connection`,
  org_mcp_server: msg`Organization MCP server`,
  org_model: msg`Model`,
  org_skill: msg`Skill`,
  org_agent: msg`Agent`,
  org_resource_grant: msg`Agent access`,
  org_policy: msg`Policy`,
} satisfies Record<string, MessageDescriptor>

/** The label for a target type, or null for one this build doesn't know. */
export const getAuditTargetLabel = (targetType: string): MessageDescriptor | null =>
  Object.hasOwn(auditTargetLabels, targetType) ? auditTargetLabels[targetType as keyof typeof auditTargetLabels] : null
