/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { PowerSyncTableName } from '@shared/powersync-tables'
import { DrizzleAppSchema, type DrizzleTableWithPowerSyncOptions } from '@powersync/drizzle-driver'
import * as tables from '../tables'

/**
 * Synced tables — type-checked against PowerSyncTableName.
 * Keys are snake_case (table names). The driver uses the table's config name, not our keys.
 */
export const syncedTables = {
  settings: tables.settingsTable,
  chat_threads: tables.chatThreadsTable,
  chat_messages: tables.chatMessagesTable,
  tasks: tables.tasksTable,
  models: tables.modelsTable,
  provider_connections: tables.providerConnectionsTable,
  prompts: tables.promptsTable,
  skills: tables.skillsTable,
  triggers: tables.triggersTable,
  model_profiles: tables.modelProfilesTable,
  devices: tables.devicesTable,
  agents: tables.agentsTable,
  projects: tables.projectsTable,
} satisfies Record<PowerSyncTableName, unknown>

/** Local-only tables — created in SQLite but never synced via PowerSync. */
export const localOnlyTables = {
  provider_connection_secrets: {
    tableDefinition: tables.providerConnectionSecretsTable,
    options: { localOnly: true },
  } satisfies DrizzleTableWithPowerSyncOptions,
  models_secrets: {
    tableDefinition: tables.modelsSecretsTable,
    options: { localOnly: true },
  } satisfies DrizzleTableWithPowerSyncOptions,
  integrations_secrets: {
    tableDefinition: tables.integrationsSecretsTable,
    options: { localOnly: true },
  } satisfies DrizzleTableWithPowerSyncOptions,
  mcp_servers: {
    tableDefinition: tables.mcpServersTable,
    options: { localOnly: true },
  } satisfies DrizzleTableWithPowerSyncOptions,
  mcp_secrets: {
    tableDefinition: tables.mcpSecretsTable,
    options: { localOnly: true },
  } satisfies DrizzleTableWithPowerSyncOptions,
  agents_system: {
    tableDefinition: tables.agentsSystemTable,
    options: { localOnly: true },
  } satisfies DrizzleTableWithPowerSyncOptions,
  agents_secrets: {
    tableDefinition: tables.agentsSecretsTable,
    options: { localOnly: true },
  } satisfies DrizzleTableWithPowerSyncOptions,
  org_policies: {
    tableDefinition: tables.orgPoliciesTable,
    options: { localOnly: true },
  } satisfies DrizzleTableWithPowerSyncOptions,
  org_disabled_catalog_models: {
    tableDefinition: tables.orgDisabledCatalogModelsTable,
    options: { localOnly: true },
  } satisfies DrizzleTableWithPowerSyncOptions,
  org_models: {
    tableDefinition: tables.orgModelsTable,
    options: { localOnly: true },
  } satisfies DrizzleTableWithPowerSyncOptions,
  org_mcp_servers: {
    tableDefinition: tables.orgMcpServersTable,
    options: { localOnly: true },
  } satisfies DrizzleTableWithPowerSyncOptions,
  org_skills: {
    tableDefinition: tables.orgSkillsTable,
    options: { localOnly: true },
  } satisfies DrizzleTableWithPowerSyncOptions,
  org_agents: {
    tableDefinition: tables.orgAgentsTable,
    options: { localOnly: true },
  } satisfies DrizzleTableWithPowerSyncOptions,
}

/**
 * Combined Drizzle schema for PowerSync AppSchema.
 */
export const drizzleSchema = {
  ...syncedTables,
  ...localOnlyTables,
  models: {
    tableDefinition: tables.modelsTable,
    options: { trackMetadata: true },
  } satisfies DrizzleTableWithPowerSyncOptions,
  provider_connections: {
    tableDefinition: tables.providerConnectionsTable,
    options: { trackMetadata: true },
  } satisfies DrizzleTableWithPowerSyncOptions,
}

/**
 * PowerSync AppSchema derived from Drizzle table definitions.
 */
export const AppSchema = new DrizzleAppSchema(drizzleSchema)
