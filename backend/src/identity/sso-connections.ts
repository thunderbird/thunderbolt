/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Settings } from '@/config/settings'
import type { db as DbType, QueryableDatabase } from '@/db/client'
import {
  account,
  identityConnection,
  type identityConnectionStatuses,
  linkReview,
  membershipSource,
  orgDomain,
  ssoProvider,
} from '@/db/schema'
import { normalizeEmail } from '@/lib/email'
import type { IdentityProviderVendor } from '@shared/identity-provider-vendor'
import { computeDiscoveryUrl, DiscoveryError, validateDiscoveryUrl } from '@better-auth/sso'
import { APIError } from 'better-auth'
import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import type { AuthAdapter } from './access'
import { insertAuditEvent } from './audit/write'
import { getCurrentOrganizationId } from './current-organization'
import { detectIdentityProvider } from './identity-provider-vendor'

/**
 * The provider built from the `OIDC_*`/`SAML_*` env, and its connection. The id is kept from the
 * single-provider releases, so existing accounts and the callback URLs IdPs know keep working.
 */
export const envSsoProviderId = 'sso'
export const envSsoConnectionId = 'sso'

/** Whether the deployment signs in through SSO connections. */
export const isSsoAuthMode = (settings: Pick<Settings, 'authMode'>) =>
  settings.authMode === 'oidc' || settings.authMode === 'saml'

export type OidcConnectionConfig = {
  issuer: string
  clientId: string
  clientSecret: string
  discoveryEndpoint?: string
}

export type SamlConnectionConfig = {
  /** Names our service provider to the IdP. */
  entityId: string
  entryPoint: string
  cert: string
  idpIssuer: string
}

/**
 * The plugin's own `domain` routing is unused: sign-in always names a provider, and the login
 * screen finds it through `org_domain` claims (`discoverSsoConnections`).
 */
const noRoutingDomain = ''

type SsoProviderRow = Pick<typeof ssoProvider.$inferInsert, 'issuer' | 'oidcConfig' | 'samlConfig'>

/** The `sso_provider` fields the SSO plugin reads, in the shape its `/sso/register` writes. */
const oidcProviderRow = ({
  issuer,
  clientId,
  clientSecret,
  discoveryEndpoint,
}: OidcConnectionConfig): SsoProviderRow => ({
  issuer,
  oidcConfig: JSON.stringify({
    issuer,
    pkce: true,
    clientId,
    clientSecret,
    // Better Auth's helper strips a trailing slash from the issuer, as OIDC Discovery requires.
    discoveryEndpoint: discoveryEndpoint || computeDiscoveryUrl(issuer),
    scopes: ['openid', 'profile', 'email'],
  }),
  samlConfig: null,
})

const samlProviderRow = ({ entityId, entryPoint, cert, idpIssuer }: SamlConnectionConfig): SsoProviderRow => ({
  // `issuer` names our service provider; the IdP is identified by idpMetadata.entityID.
  issuer: entityId,
  oidcConfig: null,
  samlConfig: JSON.stringify({ issuer: entityId, entryPoint, cert, idpMetadata: { entityID: idpIssuer } }),
})

/**
 * The env-configured provider, or null outside SSO mode. Throws when SSO mode is on and its env
 * vars are incomplete, so a misconfigured deployment fails at startup.
 */
export const envSsoProvider = (settings: Settings): SsoProviderRow | null => {
  if (settings.authMode === 'oidc') {
    if (!settings.oidcIssuer || !settings.oidcClientId || !settings.oidcClientSecret) {
      throw new Error(
        'OIDC is enabled (AUTH_MODE=oidc) but one or more required env vars are missing: ' +
          'OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET. Set all three to configure OIDC authentication.',
      )
    }
    return oidcProviderRow({
      issuer: settings.oidcIssuer,
      clientId: settings.oidcClientId,
      clientSecret: settings.oidcClientSecret,
      discoveryEndpoint: settings.oidcDiscoveryUrl,
    })
  }
  if (settings.authMode === 'saml') {
    if (!settings.samlEntryPoint || !settings.samlCert || !settings.samlEntityId || !settings.samlIdpIssuer) {
      throw new Error(
        'SAML is enabled (AUTH_MODE=saml) but one or more required env vars are missing: ' +
          'SAML_ENTRY_POINT, SAML_CERT, SAML_ENTITY_ID, SAML_IDP_ISSUER. Set all four to configure SAML authentication.',
      )
    }
    return samlProviderRow({
      entityId: settings.samlEntityId,
      entryPoint: settings.samlEntryPoint,
      cert: settings.samlCert,
      idpIssuer: settings.samlIdpIssuer,
    })
  }
  return null
}

const parseConfig = (config: string | null | undefined): Record<string, unknown> =>
  config ? (JSON.parse(config) as Record<string, unknown>) : {}

/**
 * The provider fields an env change touched, by name (`oidcConfig.clientSecret`): an audit event
 * names what changed, never a value, so a rotated secret leaves no trace of itself.
 */
const changedProviderFields = (stored: SsoProviderRow, next: SsoProviderRow) => {
  const changed = stored.issuer === next.issuer ? [] : ['issuer']
  for (const field of ['oidcConfig', 'samlConfig'] as const) {
    const [before, after] = [parseConfig(stored[field]), parseConfig(next[field])]
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
        changed.push(`${field}.${key}`)
      }
    }
  }
  return changed
}

/**
 * Write the env provider and its connection. Runs at boot, after the implicit organization exists.
 * The env stays authoritative for this one row, so editing it (a rotated client secret) applies on
 * restart, audited as `connection.updated`; connections an admin created are never touched. The first run also attributes the `sso`
 * sources of members who signed in before connections existed to this connection.
 */
export const ensureEnvSsoConnection = async (database: typeof DbType, settings: Settings) => {
  const provider = envSsoProvider(settings)
  if (!provider) {
    return
  }
  const orgId = getCurrentOrganizationId()

  await database.transaction(async (tx) => {
    const existing = await tx
      .select({
        id: ssoProvider.id,
        userId: ssoProvider.userId,
        issuer: ssoProvider.issuer,
        oidcConfig: ssoProvider.oidcConfig,
        samlConfig: ssoProvider.samlConfig,
      })
      .from(ssoProvider)
      .where(eq(ssoProvider.providerId, envSsoProviderId))
    if (existing.length > 1) {
      throw new Error(`Several sso_provider rows use the reserved provider id "${envSsoProviderId}"`)
    }
    const [current] = existing
    if (current?.userId) {
      console.warn(`The env SSO config takes over an sso_provider row "${envSsoProviderId}" a user registered`)
    }
    if (!current) {
      // Replicas booting the same upgrade race to insert this row; the loser updates the winner's.
      await tx
        .insert(ssoProvider)
        .values({ id: envSsoProviderId, providerId: envSsoProviderId, domain: noRoutingDomain, ...provider })
        .onConflictDoNothing({ target: ssoProvider.id })
    }
    const [{ id: ssoProviderId }] = await tx
      .update(ssoProvider)
      .set({ ...provider, userId: null })
      .where(eq(ssoProvider.providerId, envSsoProviderId))
      .returning()

    // Only the id: a clash on the name must fail loudly, not leave the env provider without a connection.
    const created = await tx
      .insert(identityConnection)
      .values({ id: envSsoConnectionId, orgId, name: 'SSO', ssoProviderId })
      .onConflictDoNothing({ target: identityConnection.id })
      .returning()
    if (created.length === 0) {
      // The provider row may have been recreated under a new id since.
      await tx.update(identityConnection).set({ ssoProviderId }).where(eq(identityConnection.id, envSsoConnectionId))
      const changedFields = current ? changedProviderFields(current, provider) : []
      if (changedFields.length > 0) {
        await insertAuditEvent(tx, {
          action: 'connection.updated',
          outcome: 'success',
          actor: { type: 'system' },
          target: { type: 'identity_connection', id: envSsoConnectionId },
          connectionId: envSsoConnectionId,
          metadata: { source: 'env', changedFields },
        })
      }
      return
    }
    await tx
      .update(membershipSource)
      .set({ identityConnectionId: envSsoConnectionId })
      .where(
        and(
          eq(membershipSource.orgId, orgId),
          eq(membershipSource.kind, 'sso'),
          isNull(membershipSource.identityConnectionId),
        ),
      )
    await insertAuditEvent(tx, {
      action: 'connection.created',
      outcome: 'success',
      actor: { type: 'system' },
      target: { type: 'identity_connection', id: envSsoConnectionId },
      connectionId: envSsoConnectionId,
      metadata: { source: 'env' },
    })
  })
}

export type CreateSsoConnectionInput = {
  name: string
  /** Names the connection in its callback URLs (`/sso/callback/<providerId>`). */
  providerId: string
  protocol: { oidc: OidcConnectionConfig } | { saml: SamlConnectionConfig }
  /** `oid` for Entra, `sub` for Okta and Keycloak, or a SAML attribute name. */
  matchClaim?: string
  /** Attach the SSO side to this existing connection (one with only a SCIM side) instead of creating one. */
  identityConnectionId?: string
  createdBy?: string | null
}

/** What a connection's provider id may be: it appears in callback URLs. */
export const ssoProviderIdPattern = '^[a-z0-9][a-z0-9-]{0,62}$'

/**
 * Create an SSO connection. This, `updateSsoConnection` and the env seed are the only writers: SSO
 * providers are never registered or updated through Better Auth's `/sso/*` routes, which the auth
 * guard refuses to every caller. Returns the connection id.
 */
export const createSsoConnection = async (
  database: typeof DbType,
  { name, providerId, protocol, matchClaim, identityConnectionId, createdBy = null }: CreateSsoConnectionInput,
) => {
  if (!new RegExp(ssoProviderIdPattern).test(providerId) || providerId === envSsoProviderId) {
    throw new APIError('BAD_REQUEST', {
      message: `Invalid SSO provider id "${providerId}"`,
      code: 'SSO_PROVIDER_ID_INVALID',
    })
  }
  const orgId = getCurrentOrganizationId()
  const row = 'oidc' in protocol ? oidcProviderRow(protocol.oidc) : samlProviderRow(protocol.saml)

  return database.transaction(async (tx) => {
    // provider_id has no unique constraint, so serialize creates of the same id.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`sso-provider-id:${providerId}`}))`)
    const taken = await tx.$count(ssoProvider, eq(ssoProvider.providerId, providerId))
    if (taken > 0) {
      throw new APIError('CONFLICT', {
        message: `SSO provider id "${providerId}" is already in use`,
        code: 'SSO_PROVIDER_ID_TAKEN',
      })
    }
    const [{ id: ssoProviderId }] = await tx
      .insert(ssoProvider)
      .values({ id: crypto.randomUUID(), providerId, domain: noRoutingDomain, ...row })
      .returning()
    const connectionId = identityConnectionId
      ? await attachSsoSide(tx, identityConnectionId, { ssoProviderId, matchClaim })
      : await insertConnection(tx, { orgId, name, ssoProviderId, matchClaim, createdBy })
    await insertAuditEvent(tx, {
      action: 'connection.created',
      outcome: 'success',
      actor: createdBy ? { type: 'user', id: createdBy } : { type: 'system' },
      target: { type: 'identity_connection', id: connectionId },
      connectionId,
      metadata: { side: 'sso', providerId },
    })
    return connectionId
  })
}

const insertConnection = async (
  tx: QueryableDatabase,
  values: Pick<typeof identityConnection.$inferInsert, 'orgId' | 'name' | 'ssoProviderId' | 'matchClaim' | 'createdBy'>,
) => {
  const [{ id }] = await tx
    .insert(identityConnection)
    .values({ id: crypto.randomUUID(), ...values })
    .returning()
  return id
}

const attachSsoSide = async (
  tx: QueryableDatabase,
  identityConnectionId: string,
  values: Pick<typeof identityConnection.$inferInsert, 'ssoProviderId' | 'matchClaim'>,
) => {
  const attached = await tx
    .update(identityConnection)
    .set(values)
    .where(
      and(
        eq(identityConnection.id, identityConnectionId),
        eq(identityConnection.orgId, getCurrentOrganizationId()),
        isNull(identityConnection.ssoProviderId),
        ne(identityConnection.status, 'retired'),
      ),
    )
    .returning()
  if (attached.length === 0) {
    throw new APIError('CONFLICT', {
      message: `Connection "${identityConnectionId}" cannot take an SSO side`,
      code: 'SSO_CONNECTION_UNAVAILABLE',
    })
  }
  return identityConnectionId
}

export type UpdateSsoConnectionInput = {
  identityConnectionId: string
  name?: string
  matchClaim?: string
  /** Identifying: refused when it differs from the stored one, as are `oidc.issuer` and `saml.entityId`/`idpIssuer`. */
  providerId?: string
  oidc?: Partial<OidcConnectionConfig>
  saml?: Partial<SamlConnectionConfig>
  actorId: string
  /** Better Auth's trusted-origin check, which sign-in applies to the discovery URL too. */
  isTrustedOrigin: (url: string) => boolean
}

/** The fields a protocol config may change, and those of them that move linked identities. */
const editableProviderFields = {
  oidc: { settable: ['clientId', 'clientSecret', 'discoveryEndpoint'], locked: ['clientId', 'discoveryEndpoint'] },
  saml: { settable: ['cert', 'entryPoint'], locked: ['entryPoint'] },
} as const

/** A field that decides which IdP identity an account belongs to, so it changes only while nothing depends on it. */
export type SsoLockableField = 'clientId' | 'discoveryEndpoint' | 'entryPoint' | 'matchClaim'

/**
 * The fields of an SSO connection that can't change now: its identity fields while an identity is
 * linked through it, and its match claim while one is linked or a link review is open. The edit
 * enforces exactly this, and the admin detail shows it.
 */
export const getSsoLockedFields = async (
  database: Pick<typeof DbType, '$count'>,
  {
    protocol,
    providerId,
    identityConnectionId,
  }: { protocol: 'oidc' | 'saml'; providerId: string; identityConnectionId: string },
): Promise<SsoLockableField[]> => {
  const [linked, reviewed] = await Promise.all([
    database.$count(account, eq(account.providerId, providerId)),
    database.$count(
      linkReview,
      and(
        eq(linkReview.identityConnectionId, identityConnectionId),
        inArray(linkReview.status, ['pending', 'approved']),
      ),
    ),
  ])
  if (linked > 0) {
    return [...editableProviderFields[protocol].locked, 'matchClaim']
  }
  return reviewed > 0 ? ['matchClaim'] : []
}

export type SsoSettings =
  | { protocol: 'oidc'; clientId: string; discoveryEndpoint: string | null }
  | { protocol: 'saml'; entityId: string; entryPoint: string; idpIssuer: string | null }

/** The settings an admin may see on a provider row: never the client secret or the certificate. */
export const readSsoSettings = (provider: { oidcConfig: string | null; samlConfig: string | null }): SsoSettings => {
  if (provider.oidcConfig) {
    const config = parseConfig(provider.oidcConfig)
    return {
      protocol: 'oidc',
      clientId: String(config.clientId ?? ''),
      discoveryEndpoint: typeof config.discoveryEndpoint === 'string' ? config.discoveryEndpoint : null,
    }
  }
  const config = parseConfig(provider.samlConfig)
  const idpIssuer = (config.idpMetadata as { entityID?: unknown } | undefined)?.entityID
  return {
    protocol: 'saml',
    entityId: String(config.issuer ?? ''),
    entryPoint: String(config.entryPoint ?? ''),
    idpIssuer: typeof idpIssuer === 'string' ? idpIssuer : null,
  }
}

/**
 * The vendor a provider row signs in through, for its logo: an OIDC side by its issuer or discovery URL,
 * a SAML side by the IdP's issuer or sign-in URL (the row's own `issuer` names our service provider).
 */
export const ssoProviderVendor = (provider: {
  issuer: string
  oidcConfig: string | null
  samlConfig: string | null
}): IdentityProviderVendor | null => {
  const settings = readSsoSettings(provider)
  return settings.protocol === 'oidc'
    ? (detectIdentityProvider(provider.issuer) ?? detectIdentityProvider(settings.discoveryEndpoint))
    : (detectIdentityProvider(settings.idpIssuer) ?? detectIdentityProvider(settings.entryPoint))
}

const isChange = (next: unknown, current: unknown) => next !== undefined && next !== current

const ssoConnectionNotFound = () =>
  new APIError('NOT_FOUND', { message: 'SSO connection not found', code: 'SSO_CONNECTION_NOT_FOUND' })

const envOwnedConnection = () =>
  new APIError('CONFLICT', {
    message: "This connection comes from the server's OIDC or SAML settings; change them there",
    code: 'SSO_CONNECTION_ENV_OWNED',
  })

/** Refuse a discovery URL sign-in would refuse: not a URL, or not on a trusted origin. */
export const assertDiscoveryUrl = (url: string, isTrustedOrigin: (url: string) => boolean) => {
  try {
    validateDiscoveryUrl(url, isTrustedOrigin)
  } catch (error) {
    if (!(error instanceof DiscoveryError)) {
      throw error
    }
    throw new APIError('BAD_REQUEST', {
      message: error.message,
      code: error.code === 'discovery_untrusted_origin' ? 'SSO_DISCOVERY_URL_UNTRUSTED' : 'SSO_DISCOVERY_URL_INVALID',
    })
  }
}

/**
 * Edit an SSO connection: its name, an OIDC client and discovery URL, a SAML certificate and entry
 * point, and its match claim. What names the IdP or our service provider (the provider id, the
 * OIDC issuer, the SAML entity ids) never changes, and what decides which IdP identity an account
 * belongs to (the client id, the discovery URL, the entry point, the match claim) changes only while
 * no identity is linked, so a secret or certificate rotation never makes anyone relink. The stored
 * config is merged, keeping every field it doesn't name. The event names the fields, never a value.
 */
export const updateSsoConnection = async (
  database: typeof DbType,
  {
    identityConnectionId,
    name,
    matchClaim,
    providerId,
    oidc,
    saml,
    actorId,
    isTrustedOrigin,
  }: UpdateSsoConnectionInput,
) =>
  database.transaction(async (tx) => {
    const [row] = await tx
      .select({ connection: identityConnection, provider: ssoProvider })
      .from(identityConnection)
      .innerJoin(ssoProvider, eq(ssoProvider.id, identityConnection.ssoProviderId))
      .where(
        and(eq(identityConnection.id, identityConnectionId), eq(identityConnection.orgId, getCurrentOrganizationId())),
      )
      .for('update')
    if (!row || row.connection.status === 'retired') {
      throw ssoConnectionNotFound()
    }
    if (row.connection.id === envSsoConnectionId) {
      throw envOwnedConnection()
    }
    const { connection, provider } = row
    const protocol = provider.oidcConfig ? 'oidc' : 'saml'
    if ((protocol === 'oidc' ? saml : oidc) !== undefined) {
      throw new APIError('BAD_REQUEST', {
        message: `This connection uses ${protocol.toUpperCase()}`,
        code: 'SSO_PROTOCOL_MISMATCH',
      })
    }
    const configField = protocol === 'oidc' ? 'oidcConfig' : 'samlConfig'
    const stored = parseConfig(provider[configField])
    const patch: Record<string, string | undefined> = (protocol === 'oidc' ? oidc : saml) ?? {}

    const storedIdentity: Record<string, unknown> =
      protocol === 'oidc'
        ? { issuer: stored.issuer }
        : { entityId: stored.issuer, idpIssuer: (stored.idpMetadata as { entityID?: string } | undefined)?.entityID }
    const [immutable] = [
      ...(isChange(providerId, provider.providerId) ? ['providerId'] : []),
      ...Object.keys(storedIdentity).filter((field) => isChange(patch[field], storedIdentity[field])),
    ]
    if (immutable) {
      throw new APIError('CONFLICT', {
        message: `The ${immutable} of a connection can't change; retire it and create another`,
        code: 'SSO_IDENTITY_FIELD_IMMUTABLE',
        field: immutable,
      })
    }

    const { settable, locked } = editableProviderFields[protocol]
    const updates = Object.fromEntries(
      settable.flatMap((field) => {
        // An empty discovery URL means the issuer's own, as on create.
        const next =
          field === 'discoveryEndpoint' && patch[field] === ''
            ? computeDiscoveryUrl(String(stored.issuer))
            : patch[field]
        return isChange(next, stored[field]) ? [[field, next]] : []
      }),
    )
    const lockedField = locked.find((field) => field in updates)
    const matchClaimChanged = isChange(matchClaim, connection.matchClaim)
    if (lockedField || matchClaimChanged) {
      const lockedNow = await getSsoLockedFields(tx, {
        protocol,
        providerId: provider.providerId,
        identityConnectionId: connection.id,
      })
      if (lockedField && lockedNow.includes(lockedField)) {
        throw new APIError('CONFLICT', {
          message: `The ${lockedField} can't change while identities are linked through this connection`,
          code: 'SSO_IDENTITY_FIELD_LOCKED',
          field: lockedField,
        })
      }
      if (matchClaimChanged && lockedNow.includes('matchClaim')) {
        throw new APIError('CONFLICT', {
          message: "The match claim can't change while identities are linked or awaiting review",
          code: 'SSO_MATCH_CLAIM_LOCKED',
        })
      }
    }
    if (typeof updates.discoveryEndpoint === 'string') {
      assertDiscoveryUrl(updates.discoveryEndpoint, isTrustedOrigin)
    }

    const connectionChanges = {
      ...(isChange(name, connection.name) ? { name } : {}),
      ...(matchClaimChanged ? { matchClaim } : {}),
    }
    const next = { ...provider, [configField]: JSON.stringify({ ...stored, ...updates }) }
    const changedFields = [
      ...Object.keys(connectionChanges),
      ...(Object.keys(updates).length > 0 ? changedProviderFields(provider, next) : []),
    ]
    if (changedFields.length === 0) {
      return
    }
    if (Object.keys(connectionChanges).length > 0) {
      await tx.update(identityConnection).set(connectionChanges).where(eq(identityConnection.id, connection.id))
    }
    if (Object.keys(updates).length > 0) {
      await tx
        .update(ssoProvider)
        .set({ [configField]: next[configField] })
        .where(eq(ssoProvider.id, provider.id))
    }
    await insertAuditEvent(tx, {
      action: 'connection.updated',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'identity_connection', id: connection.id },
      connectionId: connection.id,
      metadata: { side: 'sso', providerId: provider.providerId, changedFields },
    })
  })

/**
 * Retire a connection: its SSO side stops signing anyone in, and the access check stops counting
 * the `sso` sources it admitted, so members it alone let in lose access. The env connection is
 * refused (the server's settings own it), and so is a row whose SCIM side isn't retired yet:
 * retiring it outright would stop counting that side's sources while its credentials still work.
 */
export const retireSsoConnection = async (
  database: typeof DbType,
  { identityConnectionId, actorId }: { identityConnectionId: string; actorId: string },
) =>
  database.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(identityConnection)
      .where(
        and(eq(identityConnection.id, identityConnectionId), eq(identityConnection.orgId, getCurrentOrganizationId())),
      )
      // A SCIM side attached meanwhile either commits first and refuses this, or finds the row retired.
      .for('update')
    if (!row?.ssoProviderId || row.status === 'retired') {
      throw ssoConnectionNotFound()
    }
    if (row.id === envSsoConnectionId) {
      throw envOwnedConnection()
    }
    if (row.scimConnectionId && row.status !== 'scim_retired') {
      throw new APIError('CONFLICT', {
        message: 'Retire the SCIM side of this connection first',
        code: 'SCIM_SIDE_NOT_RETIRED',
      })
    }
    const [retired] = await tx
      .update(identityConnection)
      .set({ status: 'retired', retiredAt: new Date(), retiredBy: actorId })
      .where(eq(identityConnection.id, row.id))
      .returning()
    await insertAuditEvent(tx, {
      action: 'connection.retired',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'identity_connection', id: row.id },
      connectionId: row.id,
      metadata: { side: 'sso' },
    })
    return retired
  })

export type SsoConnection = {
  id: string
  scimConnectionId: string | null
  /** The claim whose value is the subject's SCIM `externalId`. */
  matchClaim: string
  status: (typeof identityConnectionStatuses)[number]
}

/**
 * The connection whose SSO side is the provider `providerId`, or null when the provider is not one
 * of ours (a row an older release let a user register) or its connection is retired.
 */
export const findSsoConnection = async (adapter: AuthAdapter, providerId: string) => {
  const provider = await adapter.findOne<{ id: string }>({
    model: 'ssoProvider',
    where: [{ field: 'providerId', value: providerId }],
  })
  if (!provider) {
    return null
  }
  return adapter.findOne<SsoConnection>({
    model: 'identityConnection',
    where: [
      { field: 'orgId', value: getCurrentOrganizationId() },
      { field: 'ssoProviderId', value: provider.id },
      { field: 'status', value: 'retired', operator: 'ne' },
    ],
  })
}

/**
 * "Require a SCIM record before first login": on while the connection has an active SCIM side. Once
 * its SCIM side starts retiring, the access check stops counting its SCIM sources, so the
 * connection admits at sign-in like one without SCIM.
 */
export const requiresScimRecord = (connection: Pick<SsoConnection, 'scimConnectionId' | 'status'>) =>
  connection.scimConnectionId !== null && connection.status === 'active'

export type SsoConnectionOption = { providerId: string; name: string; vendor: IdentityProviderVendor | null }

/**
 * The connections the login screen offers. The only connection whatever the email; otherwise the
 * one that claims the email's domain; otherwise all of them. Decided by the domain alone, never by
 * the address, so the answer reveals nothing about who is a member.
 */
export const discoverSsoConnections = async (
  database: QueryableDatabase,
  email?: string,
): Promise<SsoConnectionOption[]> => {
  const orgId = getCurrentOrganizationId()
  const connections = await database
    .select({
      id: identityConnection.id,
      providerId: ssoProvider.providerId,
      name: identityConnection.name,
      issuer: ssoProvider.issuer,
      oidcConfig: ssoProvider.oidcConfig,
      samlConfig: ssoProvider.samlConfig,
    })
    .from(identityConnection)
    .innerJoin(ssoProvider, eq(ssoProvider.id, identityConnection.ssoProviderId))
    .where(and(eq(identityConnection.orgId, orgId), ne(identityConnection.status, 'retired')))
    .orderBy(asc(identityConnection.name))
  const options = (rows: typeof connections) =>
    rows.map((row) => ({ providerId: row.providerId, name: row.name, vendor: ssoProviderVendor(row) }))

  const domain = email?.includes('@') ? normalizeEmail(email).split('@').at(-1) : undefined
  if (connections.length <= 1 || !domain) {
    return options(connections)
  }
  const [claim] = await database
    .select({ connectionId: orgDomain.claimedByConnectionId })
    .from(orgDomain)
    .where(and(eq(orgDomain.orgId, orgId), eq(orgDomain.domain, domain)))
  const claimed = connections.find((connection) => connection.id === claim?.connectionId)
  return options(claimed ? [claimed] : connections)
}
