/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType } from '@/db/client'
import { orgAgent, orgProviderConnection, orgSecret } from '@/db/schema'
import type { Settings } from '@/config/settings'
import { parsePipelinesEnv } from '@/haystack/provider'
import type { HaystackPipelineDescriptor } from '@/haystack/types'
import { insertAuditEvent } from '@/identity/audit/write'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import type { OrgDeploymentAgentConfig } from '@shared/org-agents'
import { and, eq } from 'drizzle-orm'
import { deploymentConnectionRowWhere, type DeploymentProvider, deploymentProviders } from './deployment-providers'
import { credentialState } from './resource-secrets'
import { importOrgSecret, orgSecretRuleViolations } from './secrets'
import { isStoredOrgUrl, validateOrgUrl } from './url'

/*
 * Copies the deployment's provider keys and Haystack pipelines from the env into deployment rows, once
 * per provider and once per pipeline. From then on the rows are the source of truth, managed under
 * Admin → Connections, and the env is read only to warn that it no longer applies. Every worker and
 * replica runs this at boot: the unique deployment indexes make the first insert win, and the others
 * do nothing. Nothing here logs a key, a URL or an error object.
 */

/**
 * Why an env value is stored as it is although an admin couldn't save it: a URL that isn't https (`https`) or
 * carries credentials, a query or a fragment (`url`), and a key too short or with a character outside printable
 * ASCII.
 */
type OrgRule = 'https' | 'url' | 'key_length' | 'key_characters'

export type DeploymentImportLog =
  | { event: 'deployment_env_ignored'; provider: DeploymentProvider; envVars: string[]; removed: boolean }
  | { event: 'deployment_pipeline_ignored'; pipeline: string; removed: boolean }
  | { event: 'deployment_pipeline_skipped'; pipeline: string }
  | { event: 'deployment_env_outside_org_rules'; envVar: string; rule: OrgRule }
  | { event: 'deployment_env_invalid'; envVar: string }
  | { event: 'deployment_import_failed'; provider: DeploymentProvider; pipeline?: string; errorName: string }

type DeploymentImportLogger = {
  warn: (context: DeploymentImportLog, message: string) => void
  error: (context: DeploymentImportLog, message: string) => void
}

/** One provider's env values, as the import reads them. */
type ProviderEnv = {
  provider: DeploymentProvider
  keyVar: string
  urlVar: string | null
  key: string
  rawUrl: string
  /** Whether the URL variable is set, rather than filled in with its default. */
  urlSet: boolean
  config: { workspace: string } | Record<string, never>
  /** Haystack's `HAYSTACK_WORKSPACE`, when set. */
  workspaceSet?: boolean
}

/** One provider's env values; the key and the URL as `settings` reads them, the URL's default included. */
const providerEnvOf = (
  provider: Exclude<DeploymentProvider, 'haystack'>,
  key: string,
  rawUrl: string,
  isSet: (name: string) => boolean,
): ProviderEnv => {
  const { keyVar, urlVar } = deploymentProviders[provider]
  return { provider, keyVar, urlVar, key, rawUrl, urlSet: urlVar !== null && isSet(urlVar), config: {} }
}

/** The env values of every provider the deployment configures. Unset providers are left out. */
const readProviderEnvs = (settings: Settings, env: Record<string, string | undefined>): ProviderEnv[] => {
  const isSet = (name: string) => Boolean(env[name])
  const configured = [
    providerEnvOf('anthropic', settings.anthropicApiKey, settings.anthropicBaseUrl, isSet),
    providerEnvOf('tinfoil', settings.tinfoilApiKey, settings.tinfoilEnclaveUrl, isSet),
    providerEnvOf('fireworks', settings.fireworksApiKey, deploymentProviders.fireworks.defaultUrl, isSet),
    providerEnvOf('exa', settings.exaApiKey, deploymentProviders.exa.defaultUrl, isSet),
  ].filter((providerEnv) => providerEnv.key.trim() !== '')
  if (settings.haystackBaseUrl.trim() === '') {
    return configured
  }
  const { keyVar, urlVar } = deploymentProviders.haystack
  return [
    ...configured,
    {
      provider: 'haystack',
      keyVar,
      urlVar,
      key: settings.haystackApiKey,
      rawUrl: settings.haystackBaseUrl,
      urlSet: true,
      config: { workspace: settings.haystackWorkspace },
      workspaceSet: isSet('HAYSTACK_WORKSPACE'),
    },
  ]
}

/** The error's class name, the only part of a failure safe to log. */
const errorNameOf = (error: unknown) => (error instanceof Error ? error.name : 'UnknownError')

/** The URL as it is stored (its parsed `href`), or null when it doesn't parse. */
const storedUrlOf = (raw: string) => (URL.canParse(raw.trim()) ? new URL(raw.trim()).href : null)

/** The org rules the URL breaks: at most one, since `validateOrgUrl` stops at the first. */
const brokenUrlRules = (url: string): OrgRule[] => {
  try {
    validateOrgUrl(url)
    return []
  } catch {
    // `validateOrgUrl` checks credentials, query and fragment before the scheme, and so does this.
    const parsed = new URL(url)
    const carriesExtras = parsed.username || parsed.password || url.includes('?') || url.includes('#')
    return [carriesExtras || parsed.protocol === 'https:' ? 'url' : 'https']
  }
}

/** One provider's values as they are stored, or the env variable that can't be. */
type ParsedProviderEnv = { ok: true; url: string; key: string | null } | { ok: false; envVar: string }

const parseProviderEnv = (providerEnv: ProviderEnv): ParsedProviderEnv => {
  const url = storedUrlOf(providerEnv.rawUrl)
  if (url === null) {
    return { ok: false, envVar: providerEnv.urlVar ?? providerEnv.keyVar }
  }
  const key = providerEnv.key.trim()
  if (key === '') {
    return { ok: true, url, key: null }
  }
  // The secret's `last4` must hold 4 characters.
  if ([...key].length < 4) {
    return { ok: false, envVar: providerEnv.keyVar }
  }
  return { ok: true, url, key }
}

/** The env variables of an existing row that the env now gives a different value for. */
const changedEnvVars = (
  providerEnv: ProviderEnv,
  parsed: { url: string; key: string | null },
  row: { url: string; config: unknown; secretValue: string | null },
) => {
  const config = row.config as { workspace?: string }
  const workspace = 'workspace' in providerEnv.config ? providerEnv.config.workspace : undefined
  return [
    ...(parsed.key !== null && parsed.key !== row.secretValue ? [providerEnv.keyVar] : []),
    ...(providerEnv.urlSet && providerEnv.urlVar && !isStoredOrgUrl(parsed.url, row.url) ? [providerEnv.urlVar] : []),
    ...(providerEnv.workspaceSet && workspace !== config.workspace ? ['HAYSTACK_WORKSPACE'] : []),
  ]
}

/** The env variables a provider sets, for a warning about a removed row. */
const setEnvVars = (providerEnv: ProviderEnv) => [
  ...(providerEnv.key.trim() !== '' ? [providerEnv.keyVar] : []),
  ...(providerEnv.urlSet && providerEnv.urlVar ? [providerEnv.urlVar] : []),
  ...(providerEnv.workspaceSet ? ['HAYSTACK_WORKSPACE'] : []),
]

/** Import one provider, or compare the env with the row an earlier start imported. */
const importProvider = async (
  database: typeof DbType,
  providerEnv: ProviderEnv,
  parsed: { url: string; key: string | null },
  log: DeploymentImportLogger,
) => {
  const orgId = getCurrentOrganizationId()
  await database.transaction(async (tx) => {
    const id = crypto.randomUUID()
    const inserted = await tx
      .insert(orgProviderConnection)
      .values({
        id,
        orgId,
        provider: providerEnv.provider,
        name: deploymentProviders[providerEnv.provider].name,
        url: parsed.url,
        config: providerEnv.config,
        origin: 'deployment',
        createdBy: null,
      })
      .onConflictDoNothing()
      .returning()
    if (inserted.length > 0) {
      const secretId = parsed.key === null ? null : await importOrgSecret(tx, { value: parsed.key, url: parsed.url })
      if (secretId) {
        await tx.update(orgProviderConnection).set({ secretId }).where(eq(orgProviderConnection.id, id))
      }
      await insertAuditEvent(tx, {
        action: 'org_connection.imported',
        outcome: 'success',
        actor: { type: 'system' },
        target: { type: 'org_connection', id },
        metadata: { provider: providerEnv.provider, source: 'env', credential: credentialState(secretId) },
      })
      return
    }
    const [row] = await tx
      .select({
        url: orgProviderConnection.url,
        config: orgProviderConnection.config,
        deletedAt: orgProviderConnection.deletedAt,
        secretValue: orgSecret.value,
      })
      .from(orgProviderConnection)
      .leftJoin(orgSecret, eq(orgSecret.id, orgProviderConnection.secretId))
      .where(deploymentConnectionRowWhere(providerEnv.provider))
    const removed = row.deletedAt !== null
    const envVars = removed ? setEnvVars(providerEnv) : changedEnvVars(providerEnv, parsed, row)
    if (envVars.length > 0) {
      log.warn(
        { event: 'deployment_env_ignored', provider: providerEnv.provider, envVars, removed },
        'The env sets a provider that was imported before; change it under Admin → Connections',
      )
    }
  })
}

/** What an imported pipeline stores, compared field by field on later starts. */
const pipelineRow = (pipeline: HaystackPipelineDescriptor) => ({
  name: pipeline.name,
  description: pipeline.description ?? null,
  icon: pipeline.icon ?? null,
  config: {
    pipelineName: pipeline.pipelineName,
    pipelineId: pipeline.pipelineId,
    supportedContent: pipeline.supportedContent,
  } satisfies OrgDeploymentAgentConfig,
})

/**
 * The deployment's Haystack connection row, removed or not, null when it was never imported, or `'failed'` when
 * the read failed, which is logged like a failed write: by provider only.
 */
const readHaystackConnection = async (database: typeof DbType, log: DeploymentImportLogger) => {
  try {
    const [connection] = await database
      .select({ id: orgProviderConnection.id, deletedAt: orgProviderConnection.deletedAt })
      .from(orgProviderConnection)
      .where(deploymentConnectionRowWhere('haystack'))
    return connection ?? null
  } catch (error) {
    log.error(
      { event: 'deployment_import_failed', provider: 'haystack', errorName: errorNameOf(error) },
      'Reading the Haystack connection failed',
    )
    return 'failed' as const
  }
}

/** Import each pipeline not imported yet, keyed by its public slug, onto the live Haystack connection. */
const importPipelines = async (database: typeof DbType, settings: Settings, log: DeploymentImportLogger) => {
  const pipelines = parsePipelinesEnv(settings)
  if (pipelines.length === 0) {
    return
  }
  const orgId = getCurrentOrganizationId()
  const connection = await readHaystackConnection(database, log)
  if (connection === 'failed') {
    return
  }
  for (const pipeline of pipelines) {
    if (!connection || connection.deletedAt !== null) {
      log.warn(
        { event: 'deployment_pipeline_skipped', pipeline: pipeline.id },
        'A Haystack pipeline has no live Haystack connection to run on; it is not imported',
      )
      continue
    }
    const values = pipelineRow(pipeline)
    try {
      await database.transaction(async (tx) => {
        const inserted = await tx
          .insert(orgAgent)
          .values({
            id: pipeline.id,
            orgId,
            ...values,
            url: null,
            category: 'extensible',
            providerConnectionId: connection.id,
            origin: 'deployment',
            deploymentKey: pipeline.id,
            enabled: true,
            createdBy: null,
          })
          .onConflictDoNothing()
          .returning()
        if (inserted.length > 0) {
          await insertAuditEvent(tx, {
            action: 'org_agent.created',
            outcome: 'success',
            actor: { type: 'system' },
            target: { type: 'org_agent', id: pipeline.id },
            metadata: { name: pipeline.name, source: 'env' },
          })
          return
        }
        const [row] = await tx
          .select()
          .from(orgAgent)
          .where(and(eq(orgAgent.orgId, orgId), eq(orgAgent.deploymentKey, pipeline.id)))
        const changed =
          !row ||
          row.name !== values.name ||
          row.description !== values.description ||
          row.icon !== values.icon ||
          // `jsonb` reorders keys, so the config is compared as a value, not as text.
          !Bun.deepEquals(row.config, values.config)
        const removed = row?.deletedAt != null
        if (removed || changed) {
          log.warn(
            { event: 'deployment_pipeline_ignored', pipeline: pipeline.id, removed },
            'HAYSTACK_PIPELINES changes a pipeline that was imported before; the stored one stays',
          )
        }
      })
    } catch (error) {
      log.error(
        {
          event: 'deployment_import_failed',
          provider: 'haystack',
          pipeline: pipeline.id,
          errorName: errorNameOf(error),
        },
        'Importing a Haystack pipeline failed',
      )
    }
  }
}

/** Warn, on every start, about each env value an admin couldn't have saved. The value is never logged. */
const warnOutsideOrgRules = (
  providerEnv: ProviderEnv,
  parsed: { url: string; key: string | null },
  log: DeploymentImportLogger,
) => {
  const { urlVar, keyVar } = providerEnv
  const urlRules = urlVar ? brokenUrlRules(parsed.url).map((rule) => ({ envVar: urlVar, rule })) : []
  const keyRules =
    parsed.key === null ? [] : orgSecretRuleViolations(parsed.key).map((rule) => ({ envVar: keyVar, rule }))
  for (const { envVar, rule } of [...urlRules, ...keyRules]) {
    log.warn(
      { event: 'deployment_env_outside_org_rules', envVar, rule },
      'An env value breaks a rule admins must follow; it is used as it is, and an admin change must follow the rule',
    )
  }
}

/**
 * Import the env's provider keys and Haystack pipelines into deployment rows. Runs at boot, after the
 * implicit organization exists. A provider set in the env is imported the first time no deployment
 * row exists for it, deleted or not; from then on its env values are ignored, with a warning when they
 * differ. Each failure logs only the provider and the error's class, so a database error quoting the key never reaches a log.
 */
export const importDeploymentProviders = async (
  database: typeof DbType,
  settings: Settings,
  log: DeploymentImportLogger,
  env: Record<string, string | undefined> = process.env,
) => {
  for (const providerEnv of readProviderEnvs(settings, env)) {
    const parsed = parseProviderEnv(providerEnv)
    if (!parsed.ok) {
      log.warn(
        { event: 'deployment_env_invalid', envVar: parsed.envVar },
        'An env value is unusable; it is not imported',
      )
      continue
    }
    warnOutsideOrgRules(providerEnv, parsed, log)
    try {
      await importProvider(database, providerEnv, parsed, log)
    } catch (error) {
      log.error(
        { event: 'deployment_import_failed', provider: providerEnv.provider, errorName: errorNameOf(error) },
        'Importing a deployment provider failed',
      )
    }
  }
  await importPipelines(database, settings, log)
}
