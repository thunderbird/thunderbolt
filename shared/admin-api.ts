/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Request and response types of the `/v1/admin/*` API, as they travel over the wire: timestamps
 * are ISO 8601 strings. The backend services are checked against these types
 * (`backend/src/identity/admin/api-contract.test.ts`) and the admin screens build on them.
 */

import type { IdentityProviderVendor } from './identity-provider-vendor'
import type { UsageWindow } from './usage-limits'

/** An ISO 8601 timestamp, as JSON carries a `Date`. */
export type Timestamp = string

/** The only role an admin can assign. Every member also holds `member`. */
export const adminRole = 'admin'

export type AssignableRole = typeof adminRole

/** The largest page any admin list returns. */
export const adminPageMaxSize = 100

/** The page size of every visible admin list, and the API's default `limit`. */
export const adminPageSize = 50

/** One page of a cursor-paged list. Pass `nextCursor` back as `cursor` for the next page; null on the last. */
export type Page<T> = { items: T[]; nextCursor: string | null }

export type PageQuery = { cursor?: string; limit?: number }

/** Every error code an admin route, or the admin pass mint, answers with. */
export type AdminErrorCode =
  | 'ADMIN_REQUIRED'
  | 'UNAUTHENTICATED'
  | 'ORIGIN_NOT_ALLOWED'
  | 'INTERACTIVE_SESSION_REQUIRED'
  | 'API_KEY_NOT_ALLOWED'
  | 'INVALID_CURSOR'
  | 'LINK_REVIEW_INVALID_CURSOR'
  // Members
  | 'MEMBER_NOT_FOUND'
  | 'MEMBER_ROLE_NOT_FOUND'
  | 'MEMBER_LINK_NOT_FOUND'
  | 'MEMBER_IDP_MANAGED'
  | 'MEMBER_SUSPENDED_BY_IDP'
  | 'BLOCK_SELF'
  | 'LAST_ADMIN'
  | 'DETACH_SELF'
  | 'PURGE_SELF'
  | 'FIELD_MANAGED_BY_IDP'
  | 'MEMBER_EMAIL_TAKEN'
  | 'LINK_NOT_DETACHABLE'
  | 'LINK_SOURCE_ACTIVE'
  | 'LINK_SOURCE_SUSPENDED'
  // Groups
  | 'GROUP_NOT_FOUND'
  | 'SCIM_GROUP_NOT_FOUND'
  | 'GROUP_NAME_TAKEN'
  | 'GROUP_MANAGED_BY_IDP'
  // Connections
  | 'CONNECTION_NOT_FOUND'
  | 'CONNECTION_NAME_TAKEN'
  | 'SSO_CONNECTION_NOT_FOUND'
  | 'SSO_CONNECTION_ENV_OWNED'
  | 'SSO_CONNECTION_UNAVAILABLE'
  | 'SSO_DISCOVERY_URL_INVALID'
  | 'SSO_DISCOVERY_URL_UNTRUSTED'
  | 'SSO_IDENTITY_FIELD_IMMUTABLE'
  | 'SSO_IDENTITY_FIELD_LOCKED'
  | 'SSO_MATCH_CLAIM_LOCKED'
  | 'SSO_PROTOCOL_MISMATCH'
  | 'SSO_PROVIDER_ID_INVALID'
  | 'SSO_PROVIDER_ID_TAKEN'
  | 'SCIM_CONNECTION_NOT_FOUND'
  | 'SCIM_CONNECTION_UNAVAILABLE'
  | 'SCIM_SIDE_NOT_RETIRED'
  // Admission
  | 'INVALID_DOMAIN'
  | 'DOMAIN_NOT_FOUND'
  | 'DOMAIN_NOT_VERIFIED'
  | 'DOMAIN_CLAIMED_BY_IDP'
  | 'DOMAIN_EXISTS'
  | 'SSO_MODE_REQUIRED'
  | 'ALREADY_MEMBER'
  | 'INVITATION_NOT_FOUND'
  | 'INVITATION_MEMBER_UNAVAILABLE'
  | 'LINK_REVIEW_NOT_FOUND'
  | 'LINK_REVIEW_RESOLVED'
  | 'LINK_REVIEW_SELF'
  | 'LINK_REVIEW_RECORD_EXISTS'
  | 'WAITLIST_REQUEST_NOT_FOUND'
  | 'WAITLIST_REQUEST_NOT_PENDING'
  | 'WAITLIST_APPROVAL_EMAIL_FAILED'
  // Usage
  | 'USAGE_QUOTA_UNAVAILABLE'
  | 'USAGE_REQUEST_NOT_FOUND'
  | 'USAGE_REQUEST_RESOLVED'
  | 'USAGE_LIMIT_CHANGED'
  // Audit log
  | 'AUDIT_EVENT_NOT_FOUND'
  // Admin API keys
  | 'PASS_REQUIRED'
  | 'API_KEY_NOT_FOUND'
  // Org resources
  | 'ORG_URL_INVALID'
  | 'ORG_SECRET_URL_CHANGED'
  | 'ORG_INVALID_REQUEST'
  | 'ORG_SECRET_INVALID'
  | 'ORG_SKILL_NAME_TAKEN'
  | 'ORG_SKILL_NAME_RESERVED'
  | 'ORG_SKILL_NOT_FOUND'
  | 'ORG_GRANT_EXISTS'
  | 'ORG_URL_BLOCKED'
  | 'ORG_AGENT_NOT_FOUND'
  | 'ORG_AGENT_NAME_REQUIRED'
  | 'ORG_AGENT_UNREACHABLE'
  | 'ORG_AGENT_TIMEOUT'
  | 'ORG_AGENT_NOT_ACP'
  | 'ORG_AGENT_AUTH_REQUIRED'
  | 'ORG_AGENT_CHANGED'
  | 'ORG_CONNECTION_NOT_FOUND'
  | 'ORG_MCP_SERVER_NOT_FOUND'
  | 'ORG_SECRET_REQUIRED'
  | 'ORG_MODEL_NOT_FOUND'
  | 'ORG_CONNECTION_DISABLED'
  | 'ORG_MODEL_TAKEN'
  | 'ORG_MODEL_CONNECTION_DISABLED'
  | 'ORG_MODEL_PRICE_REQUIRED'

/**
 * `POST /v1/admin-pass` on the public server: the admin pass, its expiry, and its lifetime in
 * seconds, by which a client reckons the expiry on its own clock.
 */
export type AdminPassResponse = { pass: string; expiresAt: Timestamp; expiresIn: number }

/** An admin API key as `GET /v1/admin/api-keys` lists it: never its secret. */
export type AdminApiKey = {
  id: string
  name: string | null
  /** The key's first characters, to tell keys apart. */
  start: string | null
  ownerId: string
  createdAt: Timestamp
  expiresAt: Timestamp | null
  lastUsedAt: Timestamp | null
}

export type CreateAdminApiKeyBody = { name: string }

/** `POST /v1/admin/api-keys`: the new key, its secret shown this once. */
export type CreatedAdminApiKey = Omit<AdminApiKey, 'lastUsedAt'> & { key: string }

/** An error answer. `field` names the offending field on the SSO lock and immutable-field errors. */
export type AdminErrorBody = { code: string; message?: string; field?: string }

/** Returned by a change that left no admin who can sign in without the IdP. The change stands. */
export type BreakGlassWarning = { warning?: 'NO_LOCAL_ADMIN' }

export type BreakGlassStatus = { allAdminsIdpManaged: boolean; adminCount: number; localAdminCount: number }

// Members

export type AccessRefusal = 'not_member' | 'blocked' | 'deprovisioned' | 'no_live_source' | 'sso_required'

export type AccessDecision = { allowed: true } | { allowed: false; reason: AccessRefusal }

export type MembershipSourceKind =
  | 'scim'
  | 'sso'
  | 'invitation'
  | 'domain'
  | 'waitlist'
  | 'open'
  | 'local'
  | 'bootstrap'

export type MembershipSourceStatus = 'active' | 'suspended' | 'removed'

/** What the IdP owns on a member it manages: an admin can't edit these. */
export type IdpManagedField = 'email' | 'name' | 'scimGroups' | 'status'

/** A role the member holds and the grant it comes from. */
export type MemberRoleSource = {
  role: string
  from: 'local' | 'bootstrap'
}

export type AdminMember = {
  userId: string
  email: string
  name: string
  joinedAt: Timestamp
  access: AccessDecision
  blocked: { at: Timestamp; by: string | null; reason: string | null } | null
  sources: {
    kind: MembershipSourceKind
    status: MembershipSourceStatus
    connection: { id: string; name: string } | null
  }[]
  /** Every role the member holds and where it comes from. Usable only while `access` allows them in. */
  roles: MemberRoleSource[]
  /** Every group the member is in, by name: the org's own and those synced from an IdP. */
  groups: { id: string; name: string; source: GroupSource }[]
  /** Null when no IdP manages the member. */
  idpManaged: { connections: { id: string; name: string }[]; fields: IdpManagedField[] } | null
  requiresSso: boolean
}

/** A role change that can take admin away also answers with a break-glass warning. */
export type AdminMemberWithWarning = AdminMember & BreakGlassWarning

export type ListMembersQuery = PageQuery & { q?: string; role?: 'admin' }

export type UpdateMemberBody = { name?: string; email?: string }

export type BlockMemberBody = { reason?: string }

export type GrantRoleBody = { role: AssignableRole }

// Groups

/** The connection a synced group comes from, and whose logo it shows. */
export type GroupConnection = { id: string; name: string; vendor: IdentityProviderVendor | null }

/**
 * Who owns a group. A `local` group is made and edited in Thunderbolt. A `scim` group is synced from
 * an IdP, which owns its name and members: it is read-only here.
 */
export type GroupSource = { kind: 'local' } | { kind: 'scim'; connection: GroupConnection }

export type GroupSourceKind = GroupSource['kind']

export type AdminGroup = {
  id: string
  name: string
  /** Always null for a synced group: SCIM carries none. */
  description: string | null
  memberCount: number
  createdAt: Timestamp
  source: GroupSource
}

export type AdminGroupMember = { userId: string; email: string; name: string; addedAt: Timestamp }

export type CreateGroupBody = { name: string; description?: string }

/** `source` lists only one kind: a picker that edits memberships asks for `local`. */
export type ListGroupsQuery = PageQuery & { q?: string; source?: GroupSourceKind }

export type UpdateGroupBody = { name?: string; description?: string }

export type AddGroupMemberBody = { userId: string }

export type ScimGroup = {
  id: string
  displayName: string
  externalId: string | null
  memberCount: number
}

// Connections

export type ConnectionStatus = 'active' | 'scim_retiring' | 'scim_retired' | 'retired'

export type SsoProtocol = 'oidc' | 'saml'

export type AdminConnection = {
  id: string
  name: string
  status: ConnectionStatus
  matchClaim: string
  /** Never the client secret or the certificate: only what names the IdP. */
  sso: {
    providerId: string
    protocol: SsoProtocol
    issuer: string
    envOwned: boolean
    /** Whose logo the connection shows, from its IdP's URLs. */
    vendor: IdentityProviderVendor | null
  } | null
  scim: { scimConnectionId: string } | null
  claimedDomains: string[]
  createdAt: Timestamp
}

export type ScimScope = 'scim.users.read' | 'scim.users.write' | 'scim.groups.read' | 'scim.groups.write'

/** A SCIM credential's state. Never its token. */
export type ScimCredential = {
  credentialId: string
  status: 'active' | 'expired' | 'revoked' | 'decommissioned'
  scopes: ScimScope[]
  expiresAt: Timestamp
  createdAt: Timestamp
  createdBy: string
  lastUsedAt: Timestamp | null
  revokedAt: Timestamp | null
  revokedBy: string | null
}

export type OidcSettings = { protocol: 'oidc'; clientId: string; discoveryEndpoint: string | null }

export type SamlSettings = { protocol: 'saml'; entityId: string; entryPoint: string; idpIssuer: string | null }

/** An SSO side's settings an admin may see: never the client secret or the certificate. */
export type SsoSettings = OidcSettings | SamlSettings

/** A field that decides which IdP identity an account belongs to, so it changes only while nothing depends on it. */
export type SsoLockableField = 'clientId' | 'discoveryEndpoint' | 'entryPoint' | 'matchClaim'

export type AdminConnectionDetail = Omit<AdminConnection, 'sso'> & {
  sso: (NonNullable<AdminConnection['sso']> & SsoSettings) | null
  /**
   * What an edit would refuse to change right now: the identity fields while an identity is linked,
   * and the match claim while one is linked or a link review is open.
   */
  lockedFields: SsoLockableField[]
  scimCredentials: ScimCredential[]
}

export type OidcConfig = { issuer: string; clientId: string; clientSecret: string; discoveryEndpoint?: string }

export type SamlConfig = { entityId: string; entryPoint: string; cert: string; idpIssuer: string }

export type CreateSsoConnectionBody = {
  name: string
  providerId: string
  protocol: { oidc: OidcConfig } | { saml: SamlConfig }
  matchClaim?: string
  /** Adds the SSO side to this existing (SCIM) connection. */
  identityConnectionId?: string
}

export type UpdateSsoConnectionBody = {
  name?: string
  matchClaim?: string
  providerId?: string
  oidc?: Partial<OidcConfig>
  saml?: Partial<SamlConfig>
}

/** A new SCIM-only connection, or a SCIM side on an existing (SSO) connection. */
export type CreateScimConnectionBody =
  | { name: string; expiresAt?: Timestamp }
  | { identityConnectionId: string; expiresAt?: Timestamp }

/** The connection row as SCIM creation returns it. */
export type IdentityConnectionRecord = {
  id: string
  orgId: string
  name: string
  ssoProviderId: string | null
  scimConnectionId: string | null
  status: ConnectionStatus
  retireRequestedAt: Timestamp | null
  retiredAt: Timestamp | null
  retiredBy: string | null
  createdBy: string | null
  createdAt: Timestamp
  updatedAt: Timestamp
}

/** `token` is shown once, here, and never again. */
export type CreateScimConnectionResponse = {
  connection: IdentityConnectionRecord
  credential: ScimCredential
  token: string
}

export type RotateScimCredentialBody = { expiresAt?: Timestamp }

/** `token` is shown once, here, and never again. */
export type RotateScimCredentialResponse = { credential: ScimCredential; token: string }

/** The SCIM base URL, relative to the API base (`…/v1`). */
export const scimBasePath = '/api/auth/scim/v2'

// Invitations and domains

/** `in_review`: the person joined another way that can't vouch for the address, and an admin decides. */
export type InvitationStatus = 'pending' | 'in_review' | 'accepted' | 'revoked'

export type InvitationHoldReason = 'email_unverified' | 'domain_claimed_elsewhere' | 'domain_unclaimed'

export type Invitation = {
  id: string
  email: string
  /**
   * Why it waits in review: the provider didn't confirm the address (`email_unverified`), another
   * connection claims its domain (`domain_claimed_elsewhere`), or the connection, which has SCIM,
   * doesn't claim it (`domain_unclaimed`). Null unless it was held.
   */
  heldReason: InvitationHoldReason | null
  /** Who joined while it was pending, and how: set when it is held for review, and kept once it is applied or dismissed. */
  joined: {
    userId: string
    name: string
    email: string
    via: MembershipSourceKind
    connection: { id: string; name: string } | null
  } | null
  /** The name the person gets on acceptance when they have none. */
  name: string | null
  /** The local groups accepting adds them to. A group deleted since is gone from the list. */
  groups: { id: string; name: string }[]
  status: InvitationStatus
  expiresAt: Timestamp
  idpOverride: boolean
  invitedBy: string | null
  createdAt: Timestamp
}

/**
 * `q` matches part of the email or name; `expired` keeps only the invitations past (`true`) or
 * before (`false`) their expiry.
 */
export type ListInvitationsQuery = PageQuery & { status?: InvitationStatus; q?: string; expired?: boolean }

export type WaitlistStatus = 'pending' | 'approved' | 'removed'

export type WaitlistRequest = { id: string; email: string; status: WaitlistStatus; createdAt: Timestamp }

export type ListWaitlistQuery = PageQuery & { q?: string }

export type CreateInvitationBody = {
  email: string
  idpOverride?: boolean
  name?: string
  /** Local groups of the org; any other id is refused with `GROUP_NOT_FOUND`. */
  groupIds?: string[]
}

/** Why the last verification check failed. */
export type DomainCheckError = 'TXT_RECORD_NOT_FOUND' | 'TXT_RECORD_MISMATCH' | 'DNS_LOOKUP_FAILED'

export type OrgDomain = {
  id: string
  domain: string
  verifiedAt: Timestamp | null
  lastCheckedAt: Timestamp | null
  lastCheckError: DomainCheckError | null
  enrollmentEnabled: boolean
  claimedBy: { id: string; name: string } | null
  /** The TXT record that verifies the domain. */
  record: { name: string; value: string }
  createdAt: Timestamp
}

export type AddDomainBody = { domain: string }

export type SetEnrollmentBody = { enabled: boolean }

export type ClaimDomainBody = { identityConnectionId: string }

// Link reviews

export type LinkReviewStatus = 'pending' | 'approved' | 'rejected' | 'linked'

export type LinkReviewRecord = {
  id: string
  orgId: string
  identityConnectionId: string
  trigger: 'scim_create_conflict' | 'sso_sign_in'
  externalId: string
  incomingEmail: string
  incomingName: string | null
  candidateUserId: string
  status: LinkReviewStatus
  resolvedBy: string | null
  resolvedAt: Timestamp | null
  attempts: number
  lastSeenAt: Timestamp
  createdAt: Timestamp
  updatedAt: Timestamp
}

/** A review with both identities: the arriving one and the existing account it would link to. */
export type LinkReview = LinkReviewRecord & {
  candidate: { id: string; email: string; name: string }
  connection: { id: string; name: string }
}

/** The wire shape of `GET /admin/link-reviews`; the admin client returns it as a `Page`. */
export type LinkReviewPage = { reviews: LinkReview[]; nextCursor: string | null }

/** `q` matches part of the incoming email or name, or the candidate account's. */
export type ListLinkReviewsQuery = PageQuery & { status?: LinkReviewStatus; connectionId?: string; q?: string }

// Audit

/** The changes to a user's own connections that happen only on the device, and so are client-reported. */
export const connectionEventActions = [
  'user_connection.added',
  'user_connection.updated',
  'user_connection.removed',
  'user_connection.credential_replaced',
] as const

/** What a client-reported connection event can be about. */
export const connectionEventTargetTypes = ['provider_connection', 'mcp_server', 'integration'] as const

/**
 * Every audit action the backend records. The outcome (`success`, `failure`, `denied`) is its own
 * column, so an action has no failed variant. Adding an action is a code change, not a migration.
 */
export const auditActions = [
  // Authentication and sessions
  'auth.sign_in',
  'auth.sign_out',
  'auth.session_revoked',
  'auth.session_expired',
  'account.deleted',
  // Members
  'member.admitted',
  'member.source_added',
  'member.source_suspended',
  'member.source_removed',
  'member.blocked',
  'member.unblocked',
  'member.updated',
  'member.role_granted',
  'member.role_revoked',
  'member.bootstrap_admin_granted',
  'member.purged',
  // Linking
  'link.created',
  'link.detached',
  'link_review.created',
  'link_review.approved',
  'link_review.rejected',
  // Invitations and domains
  'invitation.created',
  'invitation.accepted',
  'invitation.revoked',
  'invitation.override_used',
  'invitation.held_for_review',
  'waitlist.approved',
  'waitlist.removed',
  'domain.added',
  'domain.verified',
  'domain.removed',
  'domain.claimed',
  'domain.unclaimed',
  // Groups
  'local_group.created',
  'local_group.updated',
  'local_group.deleted',
  'local_group.member_added',
  'local_group.member_removed',
  // Connections and configuration
  'connection.created',
  'connection.updated',
  'connection.retiring',
  'connection.retired',
  'scim_credential.issued',
  'scim_credential.rotated',
  'scim_credential.revoked',
  'admission_policy.updated',
  // Provisioning, attributed to the SCIM connection
  'scim.user_created',
  'scim.user_updated',
  'scim.user_deactivated',
  'scim.user_reactivated',
  'scim.user_deleted',
  'scim.group_created',
  'scim.group_updated',
  'scim.group_deleted',
  'scim.group_members_changed',
  'scim.request',
  // A user's own connections; changes that happen only on the device are client-reported
  ...connectionEventActions,
  // Org resources
  'org_policy.updated',
  'org_connection.created',
  'org_connection.updated',
  'org_connection.deleted',
  'org_connection.restored',
  'org_connection.imported',
  'org_mcp_server.created',
  'org_mcp_server.updated',
  'org_mcp_server.deleted',
  'org_model.created',
  'org_model.updated',
  'org_model.deleted',
  'org_skill.created',
  'org_skill.updated',
  'org_skill.deleted',
  'org_agent.created',
  'org_agent.updated',
  'org_agent.deleted',
  'org_resource_grant.created',
  'org_resource_grant.deleted',
  'org_resource.access_denied',
  'usage_limit.updated',
  'usage_quota.updated',
  'usage_quota.reset',
  'usage_request.resolved',
  // Audit administration
  'audit.read_bulk',
  'audit.exported',
  'admin.access_denied',
  'admin_api_key.issued',
  'admin_api_key.revoked',
] as const

export type AuditAction = (typeof auditActions)[number]

/** Whether `action` is one this build records. */
export const isAuditAction = (action: string): action is AuditAction =>
  (auditActions as readonly string[]).includes(action)

export type AuditOutcome = 'success' | 'failure' | 'denied'

export type AuditActorType = 'user' | 'scim_connection' | 'system'

export type AuditEvent = {
  id: string
  orgId: string
  occurredAt: Timestamp
  action: string
  outcome: AuditOutcome
  reason: string | null
  actorType: AuditActorType
  actorId: string | null
  targetType: string | null
  targetId: string | null
  connectionId: string | null
  credentialId: string | null
  requestId: string | null
  reportSource: 'server' | 'client'
  changes: unknown
  metadata: unknown
  /** Sign-in events only. */
  ipAddress: string | null
  userAgent: string | null
  /** The actor's name (a person's name or email, or a connection's name), or null when none is known. */
  actorLabel: string | null
  /** The target's name (a person, connection, group, domain or invitation), or null when none is known. */
  targetLabel: string | null
  /** The name of the API key the actor acted through (`metadata.apiKeyId`), or null when none, or it's gone. */
  apiKeyLabel: string | null
}

/** The wire shape of `GET /admin/audit-events`; the admin client returns it as a `Page`. */
export type AuditEventPage = { events: AuditEvent[]; nextCursor: string | null }

export type AuditEventQuery = PageQuery & {
  action?: string
  outcome?: AuditOutcome
  actorId?: string
  targetType?: string
  targetId?: string
  connectionId?: string
  from?: Timestamp
  to?: Timestamp
  /**
   * Part of the actor's or target's name, or of the API key the actor acted through: a person's name or email, a
   * connection, group, domain or API key.
   */
  q?: string
  /**
   * The actions whose label matches the search, which the client works out from the labels it shows: the
   * search finds events that match `q` or have one of these actions. The server ignores a code it doesn't record.
   */
  qActions?: AuditAction[]
}

// Usage

/** One metered turn: an org agent's or a managed model's. */
export type UsageEvent = {
  id: string
  createdAt: Timestamp
  member: { id: string; name: string; email: string }
  /** The agent's name, even after it was removed, or its id when the row is gone; a model's id. */
  source: { kind: 'agent' | 'model'; name: string }
  inputTokens: number
  outputTokens: number
  totalTokens: number
  /** Nano-dollars, as a string: the `bigint` column can outgrow a JS number. */
  costNanoUsd: string
}

/** The wire shape of `GET /admin/usage-events`; the admin client returns it as a `Page`. */
export type UsageEventPage = { events: UsageEvent[]; nextCursor: string | null }

/**
 * `from` and `to` are `YYYY-MM-DDTHH:MM:SS`, with up to six fractional digits, then `Z` or `±HH:MM`; anything else
 * is a 422 `ORG_INVALID_REQUEST`. Without `to`, up to now; without `from`, the 30 days before `to`, or before now. A
 * `cursor` keeps the first page's "now".
 */
export type UsageQuery = { userId?: string; from?: Timestamp; to?: Timestamp }

export type UsageEventQuery = PageQuery & UsageQuery

/** `GET /admin/usage-totals`: the sums over every page of the filter. */
export type UsageTotals = { turns: number; inputTokens: number; outputTokens: number; costNanoUsd: string }

/** One agent or model in a usage report. `key` stays the same across reports; `name` is what the events list shows. */
export type UsageSourceSummary = {
  key: string
  kind: 'agent' | 'model'
  name: string
  turns: number
  inputTokens: number
  outputTokens: number
  costNanoUsd: string
}

/** `GET /admin/usage-report`: the filter's totals, the cost of the window just before it, and its cost per day. */
export type UsageReport = {
  totals: UsageTotals
  /** The cost of the same-length window that ends where this one starts. */
  previousCostNanoUsd: string
  /** Every UTC day in the window, oldest first, days without usage included. `day` is `YYYY-MM-DD`. */
  days: { day: string; costNanoUsd: string; bySource: { key: string; costNanoUsd: string }[] }[]
  /** Highest cost first. */
  sources: UsageSourceSummary[]
}

/** A member's own limit and the highest limit among their groups. The member's wins; see `effectiveMonthlyLimitCents`. */
export type MemberUsageLimit = {
  memberCents: number | null
  group: { groupId: string; name: string; cents: number } | null
}

/** Managed inference spend in a rolling window, holds included as admission counts them, beside the window's limit. */
export type RollingUsage = { spentNanoUsd: string; limitCents: number }

/** One member's usage in the window, their spend this UTC month and their limits. */
export type UsageMemberRow = {
  member: { id: string; name: string; email: string }
  turns: number
  inputTokens: number
  outputTokens: number
  costNanoUsd: string
  /** Total spend this UTC month, including holds and usage before a reset. */
  monthToDateNanoUsd: string
  /** Spend that counts toward the monthly limit. Use monthToDateNanoUsd if the server omits this field. */
  monthQuotaNanoUsd?: string
  limit: MemberUsageLimit
  /** The last 5 hours; null when no 5-hour limit applies or the member spent nothing on managed models in 7 days. */
  fiveHour: RollingUsage | null
  /** The last 7 days; null when no 7-day limit applies or the member spent nothing on managed models in them. */
  sevenDay: RollingUsage | null
}

/**
 * The wire shape of `GET /admin/usage-members`; the admin client returns it as a `Page`. Without `userId`, a page of
 * the members with usage in the window, highest cost first; with it, that member alone, even without usage.
 */
export type UsageMemberPage = { members: UsageMemberRow[]; nextCursor: string | null }

export type UsageMemberQuery = PageQuery & UsageQuery

export type UsageLimitTargetView =
  | { kind: 'member'; userId: string; name: string; email: string }
  | { kind: 'group'; groupId: string; name: string; source: GroupSourceKind }

export type UsageLimitView = { target: UsageLimitTargetView; monthlyLimitCents: number; updatedAt: Timestamp }

/** The wire shape of `GET /admin/usage-limits`: a page of the limits an admin set, newest change first. */
export type UsageLimitPage = { limits: UsageLimitView[]; nextCursor: string | null }

/** `kind` keeps to member or group limits; `userIds` (at most `adminPageMaxSize`) to those members' limits. */
export type UsageLimitQuery = PageQuery & { kind?: 'member' | 'group'; userIds?: string[] }

export type UsageLimitTarget = { kind: 'member'; userId: string } | { kind: 'group'; groupId: string }

/** `PUT /admin/usage-limits`: set a monthly limit in cents (1 to `usageLimitMaxCents`), or remove it with null. */
export type SetUsageLimitBody = { target: UsageLimitTarget; monthlyLimitCents: number | null }

/**
 * `PUT /admin/usage-limits/members`: give 1 to `usageLimitBulkMaxMembers` members the same monthly limit, or remove
 * each one's own limit with null. All or nothing: one id that is not a member refuses the whole change.
 */
export type SetMemberUsageLimitsBody = { userIds: string[]; monthlyLimitCents: number | null }

/** Each rolling limit applies per account. Null turns off just that window. */
export type UsageQuotaSettings = {
  anonymousFiveHourCents: number | null
  anonymousSevenDayCents: number | null
  registeredFiveHourCents: number | null
  registeredSevenDayCents: number | null
}

/** An organization-wide reset requires an explicit organization target. */
export type ResetUsageQuotaBody = {
  target: { kind: 'member'; userId: string } | { kind: 'organization' }
  window: UsageWindow | 'all'
}

/** A member's open request for more usage. */
export type UsageRequest = {
  id: string
  member: UsageMemberRow['member']
  window: UsageWindow
  createdAt: Timestamp
}

/**
 * The request identifies the member and the window. An admin can raise the member's monthly limit or reset
 * their 5-hour or 7-day window. A reset leaves the shared rolling limit unchanged.
 */
export type ResolveUsageRequestBody =
  | { action: 'raise'; limitCents: number }
  | { action: 'reset' }
  | { action: 'dismiss' }
