/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { isFetchNetworkError } from '@/lib/http'
import { acpHandshakeTimeoutMs } from '@shared/acp-types'
import type { AdminErrorCode, DomainCheckError } from '@shared/admin-api'
import { AdminServerUnavailableError, type AdminServerProblem } from './admin-http'
import { AdminApiError } from './client'

/** The org agent probe's deadline in seconds, as the timeout message names it. */
const probeSeconds = acpHandshakeTimeoutMs / 1000

/** The message for each admin error code. Descriptors: resolve them with `i18n._()` where they're shown. */
export const adminErrorMessages: Record<AdminErrorCode, MessageDescriptor> = {
  ADMIN_REQUIRED: msg`You're no longer an admin of this organization.`,
  UNAUTHENTICATED: msg`Your session has ended. Sign in again.`,
  INTERACTIVE_SESSION_REQUIRED: msg`The admin screens need a signed-in browser session, not a command-line sign-in.`,
  API_KEY_NOT_ALLOWED: msg`The admin screens need a signed-in session, not an API key.`,
  ORIGIN_NOT_ALLOWED: msg`This app's address isn't allowed by the server. Ask your administrator to add it to CORS_ORIGINS.`,
  INVALID_CURSOR: msg`This list changed. Reload it and try again.`,
  LINK_REVIEW_INVALID_CURSOR: msg`This list changed. Reload it and try again.`,
  MEMBER_NOT_FOUND: msg`This member no longer exists.`,
  MEMBER_ROLE_NOT_FOUND: msg`This member doesn't hold that role.`,
  MEMBER_LINK_NOT_FOUND: msg`This member isn't linked to that identity provider.`,
  MEMBER_IDP_MANAGED: msg`The identity provider still manages this member. Remove them there first.`,
  MEMBER_SUSPENDED_BY_IDP: msg`The identity provider has suspended this member. Remove them there first.`,
  BLOCK_SELF: msg`You can't block yourself.`,
  LAST_ADMIN: msg`This is the last admin. Make someone else an admin first.`,
  DETACH_SELF: msg`You can't detach your own identity provider link.`,
  PURGE_SELF: msg`You can't delete yourself.`,
  FIELD_MANAGED_BY_IDP: msg`The identity provider manages this field. Change it there.`,
  MEMBER_EMAIL_TAKEN: msg`Another member already uses this email.`,
  LINK_NOT_DETACHABLE: msg`This link can't be detached.`,
  LINK_SOURCE_ACTIVE: msg`The identity provider still provisions this member. Remove them there first.`,
  LINK_SOURCE_SUSPENDED: msg`The identity provider has suspended this member's link.`,
  GROUP_NOT_FOUND: msg`This group no longer exists.`,
  SCIM_GROUP_NOT_FOUND: msg`This group no longer exists.`,
  GROUP_NAME_TAKEN: msg`A group with this name already exists.`,
  GROUP_MANAGED_BY_IDP: msg`This group is synced from your identity provider. Change it there.`,
  CONNECTION_NOT_FOUND: msg`This connection no longer exists.`,
  CONNECTION_NAME_TAKEN: msg`A connection with this name already exists.`,
  SSO_CONNECTION_NOT_FOUND: msg`This connection has no single sign-on.`,
  SSO_CONNECTION_ENV_OWNED: msg`This connection is configured by the server's settings and can't be changed here.`,
  SSO_CONNECTION_UNAVAILABLE: msg`This connection can't take single sign-on.`,
  SSO_DISCOVERY_URL_INVALID: msg`The discovery URL isn't valid.`,
  SSO_DISCOVERY_URL_UNTRUSTED: msg`The server doesn't trust the discovery URL's origin.`,
  SSO_IDENTITY_FIELD_IMMUTABLE: msg`This field identifies the identity provider and can't be changed.`,
  SSO_IDENTITY_FIELD_LOCKED: msg`People already sign in through this connection, so this field can't change.`,
  SSO_MATCH_CLAIM_LOCKED: msg`People already sign in through this connection, so the match claim can't change.`,
  SSO_PROTOCOL_MISMATCH: msg`These settings are for a different sign-in protocol.`,
  SSO_PROVIDER_ID_INVALID: msg`The provider ID can only use lowercase letters, numbers and hyphens.`,
  SSO_PROVIDER_ID_TAKEN: msg`A connection with this provider ID already exists.`,
  SCIM_CONNECTION_NOT_FOUND: msg`This connection has no active SCIM provisioning.`,
  SCIM_CONNECTION_UNAVAILABLE: msg`This connection can't take SCIM provisioning.`,
  SCIM_SIDE_NOT_RETIRED: msg`Retire SCIM provisioning on this connection first.`,
  INVALID_DOMAIN: msg`That isn't a valid domain.`,
  DOMAIN_NOT_FOUND: msg`This domain no longer exists.`,
  DOMAIN_NOT_VERIFIED: msg`Verify this domain first.`,
  DOMAIN_CLAIMED_BY_IDP: msg`An identity provider claims this domain.`,
  SSO_MODE_REQUIRED: msg`Claiming a domain needs the server to run in an SSO mode.`,
  DOMAIN_EXISTS: msg`This domain has already been added.`,
  ALREADY_MEMBER: msg`This person is already a member.`,
  INVITATION_NOT_FOUND: msg`This invitation no longer exists.`,
  WAITLIST_REQUEST_NOT_FOUND: msg`This request no longer exists.`,
  WAITLIST_REQUEST_NOT_PENDING: msg`This request is no longer waiting.`,
  WAITLIST_APPROVAL_EMAIL_FAILED: msg`The request was approved, but the email didn't send. They can still sign in by asking for an email code.`,
  USAGE_QUOTA_UNAVAILABLE: msg`Usage settings aren't ready yet. Try again shortly.`,
  USAGE_REQUEST_NOT_FOUND: msg`This usage request no longer exists.`,
  USAGE_REQUEST_RESOLVED: msg`Another admin has already resolved this usage request.`,
  USAGE_LIMIT_CHANGED: msg`The member's limit or usage has changed. Review the latest amounts and try again.`,
  INVITATION_MEMBER_UNAVAILABLE: msg`The person who joined is no longer a member with access.`,
  LINK_REVIEW_NOT_FOUND: msg`This review no longer exists.`,
  LINK_REVIEW_RESOLVED: msg`Someone has already decided this review.`,
  LINK_REVIEW_SELF: msg`You can't decide a review of your own account.`,
  LINK_REVIEW_RECORD_EXISTS: msg`The identity provider has already provisioned this person.`,
  AUDIT_EVENT_NOT_FOUND: msg`This event isn't in your organization's audit log.`,
  PASS_REQUIRED: msg`This needs an admin's signed-in session, not an API key.`,
  API_KEY_NOT_FOUND: msg`This admin API key no longer exists.`,
  ORG_URL_INVALID: msg`Enter a secure URL with no username, password, query or fragment.`,
  ORG_SECRET_URL_CHANGED: msg`The URL changed. Enter the key again to send it to the new URL.`,
  ORG_INVALID_REQUEST: msg`Some of these values aren't valid. Check them and try again.`,
  ORG_SECRET_INVALID: msg`Enter a valid key, with no spaces.`,
  ORG_SKILL_NAME_TAKEN: msg`A skill with this name already exists.`,
  ORG_SKILL_NAME_RESERVED: msg`A built-in skill already uses this slug or name. Choose another one.`,
  ORG_SKILL_NOT_FOUND: msg`This skill no longer exists.`,
  ORG_GRANT_EXISTS: msg`This group already has access.`,
  ORG_URL_BLOCKED: msg`This URL points at an address this server isn't allowed to reach.`,
  ORG_AGENT_NOT_FOUND: msg`This agent no longer exists.`,
  ORG_AGENT_NAME_REQUIRED: msg`Enter a name. The agent didn't report one.`,
  ORG_AGENT_UNREACHABLE: msg`Couldn't reach the agent. Check the URL and try again.`,
  ORG_AGENT_TIMEOUT: msg`The agent didn't answer within ${probeSeconds} seconds.`,
  ORG_AGENT_NOT_ACP: msg`The agent's reply isn't ACP. Check the URL points at an ACP agent.`,
  ORG_AGENT_AUTH_REQUIRED: msg`This agent asks for a sign-in. Agents that need one aren't supported.`,
  ORG_AGENT_CHANGED: msg`Another admin changed this agent's URL meanwhile. The form now shows their version. Make your changes again.`,
  ORG_CONNECTION_NOT_FOUND: msg`This connection no longer exists.`,
  ORG_MCP_SERVER_NOT_FOUND: msg`This MCP server no longer exists.`,
  ORG_SECRET_REQUIRED: msg`Enter an API key for this provider.`,
  ORG_MODEL_NOT_FOUND: msg`This model no longer exists.`,
  ORG_CONNECTION_DISABLED: msg`This connection is turned off. Turn it on to add models.`,
  ORG_MODEL_CONNECTION_DISABLED: msg`This model's connection is turned off. Turn the connection on to turn the model on.`,
  ORG_MODEL_TAKEN: msg`This connection already has a model with this ID.`,
  ORG_MODEL_PRICE_REQUIRED: msg`This model ID has no prices yet. Enter its prices to save.`,
}

/** Why a domain's last verification check failed. */
export const domainCheckErrorMessages: Record<DomainCheckError, MessageDescriptor> = {
  TXT_RECORD_NOT_FOUND: msg`No verification record was found. DNS changes can take a while to appear.`,
  TXT_RECORD_MISMATCH: msg`A verification record was found, but its value doesn't match.`,
  DNS_LOOKUP_FAILED: msg`The DNS lookup failed. Try again later.`,
}

/** Why an admin request never reached the admin server. */
export const adminServerMessages: Record<AdminServerProblem, MessageDescriptor> = {
  not_configured: msg`This deployment has no admin server configured.`,
  unreachable: msg`Can't reach the admin server. Connect to your organization's private network.`,
  local_network_access_denied: msg`Your browser is blocking this site from reaching the admin server on your organization's private network. Allow local network access for this site in the site settings next to the address bar, then reload.`,
}

const genericError = msg`Something went wrong. Try again.`
const networkError = msg`Couldn't reach the server. Check your connection and try again.`

/** The message to show for a failed admin request: its code's message, or a generic one. */
export const getAdminErrorMessage = (error: unknown): MessageDescriptor => {
  if (error instanceof AdminApiError && Object.hasOwn(adminErrorMessages, error.code)) {
    return adminErrorMessages[error.code as AdminErrorCode]
  }
  if (error instanceof AdminServerUnavailableError) {
    return adminServerMessages[error.problem]
  }
  if (error instanceof Error && isFetchNetworkError(error)) {
    return networkError
  }
  return genericError
}
