/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { orgAgentCategories, type OrgAgentCapabilities, orgGrantableResourceTypes } from '@shared/org-agents'
import { imageSupportValues } from '@shared/models'
import {
  type OrgConnectionConfig,
  orgMcpServerTypes,
  orgProviderTypes,
  type OrgProviderType,
} from '@shared/org-connections'
import { orgModelVisibilities } from '@shared/org-models'
import { orgResourceOrigins } from '@shared/org-resources'
import { usageLimitMaxCents } from '@shared/usage-limits'
import { sql, type SQL } from 'drizzle-orm'
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import { user } from './auth-schema'
import { encryptedText } from './encrypted-text'
import { identityConnection, localGroup, orgMembership, organization } from './identity-schema'

/*
 * Resources an org admin sets up for every member: provider connections and their keys, MCP
 * servers, models, skills, agents, group grants and policies. Server-only, never synced through
 * PowerSync and never in `powersyncTableNames`, so the upload endpoint refuses them. Members read
 * them through `GET /v1/org/resources`. Resources are soft-deleted; secrets and grants are
 * hard-deleted, and a policy row is never deleted (a missing row reads as the default).
 */

/** A SQL `in` list of constant values. Trusted constants only: the values are quoted, not bound. */
const sqlList = (values: readonly string[]): SQL => sql.raw(values.map((value) => `'${value}'`).join(', '))

/** One stored key, sealed at rest. Its value is sent only to `bound_url`; owners point at it through `secret_id`. */
export const orgSecret = pgTable(
  'org_secret',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id),
    value: encryptedText('value').notNull(),
    last4: text('last4').notNull(),
    boundUrl: text('bound_url').notNull(),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [check('org_secret_last4_length', sql`length(${table.last4}) = 4`)],
)

/** An AI, search or agent provider the org uses. `config` is typed per provider in `shared/org-connections.ts`. */
export const orgProviderConnection = pgTable(
  'org_provider_connection',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id),
    provider: text('provider', { enum: orgProviderTypes }).notNull(),
    name: text('name').notNull(),
    url: text('url').notNull(),
    config: jsonb('config').$type<OrgConnectionConfig[OrgProviderType]>().default({}).notNull(),
    secretId: text('secret_id')
      .unique()
      .references(() => orgSecret.id, { onDelete: 'set null' }),
    origin: text('origin', { enum: orgResourceOrigins }).default('admin').notNull(),
    enabled: boolean('enabled').default(true).notNull(),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    deletedAt: timestamp('deleted_at'),
  },
  (table) => [
    check('org_provider_connection_provider', sql`${table.provider} in (${sqlList(orgProviderTypes)})`),
    check('org_provider_connection_origin', sql`${table.origin} in (${sqlList(orgResourceOrigins)})`),
    index('org_provider_connection_org_id_idx')
      .on(table.orgId)
      .where(sql`${table.deletedAt} is null`),
    // Includes soft-deleted rows on purpose: a removed deployment connection is never imported again.
    uniqueIndex('org_provider_connection_deployment_uidx')
      .on(table.orgId, table.provider)
      .where(sql`${table.origin} = 'deployment'`),
  ],
)

/** An MCP server for every member, HTTP or SSE. `secret_id` holds an optional bearer token. */
export const orgMcpServer = pgTable(
  'org_mcp_server',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id),
    name: text('name').notNull(),
    type: text('type', { enum: orgMcpServerTypes }).default('http').notNull(),
    url: text('url').notNull(),
    secretId: text('secret_id')
      .unique()
      .references(() => orgSecret.id, { onDelete: 'set null' }),
    enabled: boolean('enabled').default(true).notNull(),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    deletedAt: timestamp('deleted_at'),
  },
  (table) => [
    check('org_mcp_server_type', sql`${table.type} in (${sqlList(orgMcpServerTypes)})`),
    index('org_mcp_server_org_id_idx')
      .on(table.orgId)
      .where(sql`${table.deletedAt} is null`),
  ],
)

/**
 * A model on an org connection (`origin = 'admin'`), or a built-in one (`origin = 'deployment'`, keyed
 * by its public slug in `catalog_model`). A deployment row is seeded once per slug with the model's
 * settings; one with no settings yet is only an on/off switch.
 */
export const orgModel = pgTable(
  'org_model',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id),
    providerConnectionId: text('provider_connection_id').references(() => orgProviderConnection.id),
    origin: text('origin', { enum: orgResourceOrigins }).default('admin').notNull(),
    catalogModel: text('catalog_model'),
    name: text('name'),
    model: text('model'),
    vendor: text('vendor'),
    description: text('description'),
    enabled: boolean('enabled').default(true).notNull(),
    toolUsage: boolean('tool_usage').default(true).notNull(),
    isConfidential: boolean('is_confidential').default(false).notNull(),
    startWithReasoning: boolean('start_with_reasoning').default(false).notNull(),
    reasoningEffort: text('reasoning_effort'),
    supportsParallelToolCalls: boolean('supports_parallel_tool_calls').default(true).notNull(),
    contextWindow: integer('context_window'),
    imageSupport: text('image_support', { enum: imageSupportValues }),
    visibility: text('visibility', { enum: orgModelVisibilities }).default('members').notNull(),
    /** The model's output limit, which sizes a request's hold. Never shown in the UI. */
    maxOutputTokens: integer('max_output_tokens'),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    deletedAt: timestamp('deleted_at'),
  },
  (table) => [
    check('org_model_visibility', sql`${table.visibility} in (${sqlList(orgModelVisibilities)})`),
    check(
      'org_model_origin_shape',
      sql`(${table.origin} = 'deployment' and ${table.catalogModel} is not null) or (${table.origin} = 'admin' and ${table.catalogModel} is null and ${table.providerConnectionId} is not null and ${table.name} is not null and ${table.model} is not null)`,
    ),
    uniqueIndex('org_model_catalog_model_uidx')
      .on(table.orgId, table.catalogModel)
      .where(sql`${table.catalogModel} is not null`),
    index('org_model_org_id_idx')
      .on(table.orgId)
      .where(sql`${table.deletedAt} is null`),
  ],
)

/** A skill the built-in agent loads for every member. `name` is the slash slug. */
export const orgSkill = pgTable(
  'org_skill',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id),
    name: text('name').notNull(),
    label: text('label'),
    description: text('description'),
    instruction: text('instruction').notNull(),
    enabled: boolean('enabled').default(true).notNull(),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    deletedAt: timestamp('deleted_at'),
  },
  (table) => [
    uniqueIndex('org_skill_org_id_name_uidx')
      .on(table.orgId, table.name)
      .where(sql`${table.deletedAt} is null`),
  ],
)

/** Registered agents use a server URL or a pipeline-service workspace connection. */
export const orgAgent = pgTable(
  'org_agent',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id),
    name: text('name').notNull(),
    description: text('description'),
    icon: text('icon'),
    url: text('url'),
    category: text('category', { enum: orgAgentCategories }).default('sealed').notNull(),
    capabilities: jsonb('capabilities').$type<OrgAgentCapabilities>(),
    capabilitiesProbedAt: timestamp('capabilities_probed_at'),
    providerConnectionId: text('provider_connection_id').references(() => orgProviderConnection.id),
    origin: text('origin', { enum: orgResourceOrigins }).default('admin').notNull(),
    deploymentKey: text('deployment_key'),
    config: jsonb('config').default({}).notNull(),
    enabled: boolean('enabled').default(true).notNull(),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    deletedAt: timestamp('deleted_at'),
  },
  (table) => [
    check('org_agent_category', sql`${table.category} in (${sqlList(orgAgentCategories)})`),
    check('org_agent_endpoint', sql`${table.url} is not null or ${table.providerConnectionId} is not null`),
    check(
      'org_agent_origin_shape',
      sql`${table.origin} in (${sqlList(orgResourceOrigins)}) and (${table.origin} = 'deployment') = (${table.deploymentKey} is not null)`,
    ),
    // Includes soft-deleted rows on purpose: a removed deployment agent is never imported again.
    uniqueIndex('org_agent_deployment_key_uidx')
      .on(table.orgId, table.deploymentKey)
      .where(sql`${table.deploymentKey} is not null`),
  ],
)

/**
 * Gives a local group, or a SCIM group by its stable plugin id, access to a resource. Hard-deleted;
 * the audit log keeps the history. `resource_id` has no foreign key (it is polymorphic), so a grant
 * on a removed resource stays inert.
 */
export const orgResourceGrant = pgTable(
  'org_resource_grant',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id),
    resourceType: text('resource_type', { enum: orgGrantableResourceTypes }).notNull(),
    resourceId: text('resource_id').notNull(),
    localGroupId: text('local_group_id').references(() => localGroup.id, { onDelete: 'cascade' }),
    identityConnectionId: text('identity_connection_id').references(() => identityConnection.id, {
      onDelete: 'cascade',
    }),
    scimGroupId: text('scim_group_id'),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    check('org_resource_grant_resource_type', sql`${table.resourceType} in (${sqlList(orgGrantableResourceTypes)})`),
    check(
      'org_resource_grant_one_target',
      sql`(${table.localGroupId} is not null and ${table.identityConnectionId} is null and ${table.scimGroupId} is null) or (${table.localGroupId} is null and ${table.identityConnectionId} is not null and ${table.scimGroupId} is not null)`,
    ),
    unique('org_resource_grant_local_unique').on(table.orgId, table.resourceType, table.resourceId, table.localGroupId),
    unique('org_resource_grant_scim_unique').on(
      table.orgId,
      table.resourceType,
      table.resourceId,
      table.identityConnectionId,
      table.scimGroupId,
    ),
    index('org_resource_grant_resource_idx').on(table.orgId, table.resourceType, table.resourceId),
    index('org_resource_grant_local_group_idx').on(table.localGroupId),
    index('org_resource_grant_scim_group_idx').on(table.identityConnectionId, table.scimGroupId),
  ],
)

/** One org policy override. A missing row reads as the default; rows are never deleted. */
export const orgPolicy = pgTable(
  'org_policy',
  {
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id),
    key: text('key').notNull(),
    value: text('value').notNull(),
    updatedBy: text('updated_by').references(() => user.id, { onDelete: 'set null' }),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [primaryKey({ name: 'org_policy_pk', columns: [table.orgId, table.key] })],
)

/**
 * A monthly usage limit in cents on a member or a group: a local group, or a SCIM group by its stable plugin id, as
 * in `org_resource_grant`. Hard-deleted when removed; the audit log keeps the history.
 */
export const orgUsageLimit = pgTable(
  'org_usage_limit',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id),
    membershipId: text('membership_id').references(() => orgMembership.id, { onDelete: 'cascade' }),
    localGroupId: text('local_group_id').references(() => localGroup.id, { onDelete: 'cascade' }),
    identityConnectionId: text('identity_connection_id').references(() => identityConnection.id, {
      onDelete: 'cascade',
    }),
    scimGroupId: text('scim_group_id'),
    monthlyLimitCents: integer('monthly_limit_cents').notNull(),
    updatedBy: text('updated_by').references(() => user.id, { onDelete: 'set null' }),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    check(
      'org_usage_limit_one_target',
      sql`(${table.membershipId} is not null and ${table.localGroupId} is null and ${table.identityConnectionId} is null and ${table.scimGroupId} is null) or (${table.membershipId} is null and ${table.localGroupId} is not null and ${table.identityConnectionId} is null and ${table.scimGroupId} is null) or (${table.membershipId} is null and ${table.localGroupId} is null and ${table.identityConnectionId} is not null and ${table.scimGroupId} is not null)`,
    ),
    check(
      'org_usage_limit_cents_range',
      sql`${table.monthlyLimitCents} between 1 and ${sql.raw(String(usageLimitMaxCents))}`,
    ),
    unique('org_usage_limit_member_unique').on(table.orgId, table.membershipId),
    unique('org_usage_limit_local_unique').on(table.orgId, table.localGroupId),
    unique('org_usage_limit_scim_unique').on(table.orgId, table.identityConnectionId, table.scimGroupId),
  ],
)
