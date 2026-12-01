/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type {
  auditEvent,
  identityConnectionStatuses,
  membershipSourceKinds,
  membershipSourceStatuses,
  orgAgent,
  orgMcpServer,
  orgModel,
  orgProviderConnection,
  orgResourceGrant,
} from '@/db/schema'
import type { getAdminAgent, listAdminAgents, listMemberAgents, OrgAgentView } from '@/org/agents'
import type {
  connectionAgentGrantsQuerySchema,
  createOrgAgentSchema,
  localGroupAgentGrantsQuerySchema,
  updateOrgAgentSchema,
} from '@/org/agents-routes'
import type { OrgProviderConnectionView, testOrgProviderConnection } from '@/org/connections'
import type { createOrgConnectionBody, testOrgConnectionBody, updateOrgConnectionBody } from '@/org/connections-routes'
import type { listConnectionAgentGrants, listLocalGroupAgentGrants, listMemberAgentAccess } from '@/org/grants'
import type { listMemberMcpServers, OrgMcpServerView, testOrgMcpServer } from '@/org/mcp-servers'
import type { createOrgMcpServerBody, testOrgMcpServerBody, updateOrgMcpServerBody } from '@/org/mcp-servers-routes'
import type { createOrgMemberRoutes } from '@/org/member-routes'
import type { listCatalogModels, listDisabledCatalogModels, setCatalogModelEnabled } from '@/org/catalog-models'
import type { updateOrgCatalogModelBody } from '@/org/catalog-models-routes'
import type { listDeploymentAgents, setDeploymentAgentEnabled } from '@/org/deployment-agents'
import type { updateOrgDeploymentAgentBody } from '@/org/deployment-agents-routes'
import type {
  createOrgModels,
  listMemberModels,
  listOrgModelCatalog,
  listOrgModels,
  OrgModelView,
  testOrgModel,
  updateOrgModel,
} from '@/org/models'
import type {
  createOrgModelsBodySchema,
  orgModelCatalogQuerySchema,
  testOrgModelBodySchema,
  updateOrgModelBodySchema,
} from '@/org/models-routes'
import type { createOrgSkill, listMemberSkills, listOrgSkills, updateOrgSkill } from '@/org/skills'
import type { createOrgSkillBodySchema, updateOrgSkillBodySchema } from '@/org/skills-routes'
import type {
  AdminOrgAgent,
  CreateOrgAgentBody,
  ConnectionOrgAgentGrant,
  ConnectionOrgAgentGrantsQuery,
  GroupOrgAgentGrant,
  MemberOrgAgentAccess,
  LocalGroupAgentGrantsQuery,
  MemberOrgAgent,
  OrgAgentCategory,
  OrgDeploymentAgent,
  UpdateOrgDeploymentAgentBody,
  OrgGrantableResourceType,
  UpdateOrgAgentBody,
} from '@shared/org-agents'
import type {
  CreateOrgMcpServerBody,
  CreateOrgProviderConnectionBody,
  MemberOrgMcpServer,
  OrgMcpServer,
  OrgMcpServerTestResult,
  OrgConnectionTestResult,
  OrgCreatableProviderType,
  OrgMcpServerType,
  OrgProviderConnection,
  OrgProviderType,
  TestOrgMcpServerBody,
  TestOrgProviderConnectionBody,
  UpdateOrgMcpServerBody,
  UpdateOrgProviderConnectionBody,
} from '@shared/org-connections'
import type { OrgCatalogModel, UpdateOrgCatalogModelBody } from '@shared/org-catalog-models'
import type {
  CreateOrgModelsBody,
  MemberOrgModel,
  OrgModel,
  OrgModelCatalogResult,
  OrgModelTestResult,
  TestOrgModelBody,
  UpdateOrgModelBody,
} from '@shared/org-models'
import type { OrgResourceOrigin, OrgResourcesResponse } from '@shared/org-resources'
import type { CreateOrgSkillBody, MemberOrgSkill, OrgSkill, UpdateOrgSkillBody } from '@shared/org-skills'
import type { getOrgPolicies, updateOrgPolicies } from '@/org/policies'
import type { orgPolicyPatchSchema } from '@/org/policies-routes'
import type * as Api from '@shared/admin-api'
import type { OrgPolicyValues } from '@shared/org-policies'
import { describe, expect, it } from 'bun:test'
import type { Static } from 'elysia'
import type { AccessDecision, AccessRefusal } from '../access'
import type { AuditLabels } from '../audit/labels'
import type { DomainCheckError } from '../domains'
import type { SsoLockableField, SsoSettings } from '../sso-connections'
import type { approveLinkReview, listLinkReviews } from '../link-reviews'
import type { adminRole, assignableRoles } from '../roles'
import type { createScimConnection, rotateScimCredential } from '../scim/connections'
import type { signAdminPass } from '../admin-pass'
import type { DomainView, InvitationView } from './admission'
import type { WaitlistRequestView } from './waitlist'
import type { issueAdminApiKey, listAdminApiKeys } from './api-keys'
import type { ConnectionView, getConnection } from './connections'
import type { GroupMemberView, GroupView, ScimGroupView } from './groups'
import type { BreakGlassStatus, breakGlassWarning, idpManagedFields, MemberView } from './members'
import type { Page } from './pagination'

/** What JSON makes of a value: a `Date` arrives as its ISO string. */
type Wire<T> = T extends Date
  ? string
  : T extends readonly (infer Item)[]
    ? Wire<Item>[]
    : T extends object
      ? { [K in keyof T]: Wire<T[K]> }
      : T

/** Compiles only when the two types accept exactly the same values. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

const contract = <T extends true>() => true as T

type Resolved<F extends (...args: never[]) => unknown> = Awaited<ReturnType<F>>

/** What `GET /org/resources` answers with, read from the route's own type. */
type MemberResourcesReply = ReturnType<
  typeof createOrgMemberRoutes
>['~Routes']['org']['resources']['get']['response'][200]

/**
 * The admin services' responses against `shared/admin-api.ts`. The assertions are types: a drift on
 * either side fails `tsc`. The runtime check only gives bun something to run.
 */
describe('admin API contract', () => {
  it('matches the shared types', () => {
    const checks = [
      contract<Same<typeof adminRole, typeof Api.adminRole>>(),
      contract<Same<(typeof assignableRoles)[number], Api.AssignableRole>>(),
      contract<Same<Wire<Page<string>>, Api.Page<string>>>(),
      contract<Same<Resolved<typeof breakGlassWarning>, Api.BreakGlassWarning>>(),
      contract<Same<BreakGlassStatus, Api.BreakGlassStatus>>(),
      // Members
      contract<Same<AccessRefusal, Api.AccessRefusal>>(),
      contract<Same<AccessDecision, Api.AccessDecision>>(),
      contract<Same<(typeof membershipSourceKinds)[number], Api.MembershipSourceKind>>(),
      contract<Same<(typeof membershipSourceStatuses)[number], Api.MembershipSourceStatus>>(),
      contract<Same<(typeof idpManagedFields)[number], Api.IdpManagedField>>(),
      contract<Same<Wire<MemberView>, Api.AdminMember>>(),
      // Groups
      contract<Same<Wire<GroupView>, Api.AdminGroup>>(),
      contract<Same<Wire<GroupMemberView>, Api.AdminGroupMember>>(),
      contract<Same<Wire<ScimGroupView>, Api.ScimGroup>>(),
      // Connections
      contract<Same<(typeof identityConnectionStatuses)[number], Api.ConnectionStatus>>(),
      contract<Same<Wire<ConnectionView>, Api.AdminConnection>>(),
      contract<Same<SsoSettings, Api.SsoSettings>>(),
      contract<Same<SsoLockableField, Api.SsoLockableField>>(),
      contract<Same<Wire<Resolved<typeof getConnection>>, Api.AdminConnectionDetail>>(),
      contract<Same<Wire<Resolved<typeof createScimConnection>>, Api.CreateScimConnectionResponse>>(),
      contract<Same<Wire<Resolved<typeof rotateScimCredential>>, Api.RotateScimCredentialResponse>>(),
      // Admission
      contract<Same<Wire<InvitationView>, Api.Invitation>>(),
      contract<Same<Wire<WaitlistRequestView>, Api.WaitlistRequest>>(),
      contract<Same<Wire<DomainView>, Api.OrgDomain>>(),
      contract<Same<DomainCheckError, Api.DomainCheckError>>(),
      contract<Same<Wire<Resolved<typeof listLinkReviews>>, Api.LinkReviewPage>>(),
      contract<Same<Wire<Resolved<typeof approveLinkReview>>, Api.LinkReviewRecord>>(),
      // Audit
      contract<Same<Wire<typeof auditEvent.$inferSelect> & AuditLabels, Api.AuditEvent>>(),
      // Admin pass and admin API keys
      contract<Same<Resolved<typeof signAdminPass>, Api.AdminPassResponse>>(),
      contract<Same<Wire<Resolved<typeof listAdminApiKeys>>[number], Api.AdminApiKey>>(),
      contract<Same<Wire<Resolved<typeof issueAdminApiKey>>, Api.CreatedAdminApiKey>>(),
      // Org policies
      contract<Same<Resolved<typeof getOrgPolicies>, OrgPolicyValues>>(),
      contract<Same<Resolved<typeof updateOrgPolicies>, OrgPolicyValues>>(),
      contract<Same<Static<typeof orgPolicyPatchSchema>, Partial<OrgPolicyValues>>>(),
      // Org resources
      contract<Same<MemberResourcesReply, OrgResourcesResponse>>(),
      contract<Same<Resolved<typeof listMemberModels>, MemberOrgModel[]>>(),
      contract<Same<Resolved<typeof listDisabledCatalogModels>, string[]>>(),
      contract<Same<Resolved<typeof listCatalogModels>, OrgCatalogModel[]>>(),
      contract<Same<Resolved<typeof setCatalogModelEnabled>, OrgCatalogModel>>(),
      contract<Same<Static<typeof updateOrgCatalogModelBody>, UpdateOrgCatalogModelBody>>(),
      contract<Same<Resolved<typeof listDeploymentAgents>, OrgDeploymentAgent[]>>(),
      contract<Same<Resolved<typeof setDeploymentAgentEnabled>, OrgDeploymentAgent>>(),
      contract<Same<Static<typeof updateOrgDeploymentAgentBody>, UpdateOrgDeploymentAgentBody>>(),
      contract<Same<Resolved<typeof listMemberMcpServers>, MemberOrgMcpServer[]>>(),
      contract<Same<Resolved<typeof listMemberSkills>, MemberOrgSkill[]>>(),
      contract<Same<Resolved<typeof listMemberAgents>, MemberOrgAgent[]>>(),
      // Org skills
      contract<Same<Wire<Resolved<typeof listOrgSkills>>, OrgSkill[]>>(),
      contract<Same<Wire<Resolved<typeof createOrgSkill>>, OrgSkill>>(),
      contract<Same<Wire<Resolved<typeof updateOrgSkill>>, OrgSkill>>(),
      contract<Same<Static<typeof createOrgSkillBodySchema>, CreateOrgSkillBody>>(),
      contract<Same<Static<typeof updateOrgSkillBodySchema>, UpdateOrgSkillBody>>(),
      contract<Same<(typeof orgProviderConnection.$inferSelect)['provider'], OrgProviderType>>(),
      // A member's org model carries its connection's provider type, and only one a model can run on.
      contract<Same<MemberOrgModel['provider'], OrgCreatableProviderType>>(),
      contract<Same<(typeof orgProviderConnection.$inferSelect)['origin'], OrgResourceOrigin>>(),
      contract<Same<(typeof orgMcpServer.$inferSelect)['type'], OrgMcpServerType>>(),
      contract<
        Same<NonNullable<(typeof orgModel.$inferSelect)['imageSupport']>, NonNullable<MemberOrgModel['imageSupport']>>
      >(),
      contract<Same<(typeof orgAgent.$inferSelect)['category'], OrgAgentCategory>>(),
      contract<Same<(typeof orgAgent.$inferSelect)['origin'], OrgResourceOrigin>>(),
      contract<Same<(typeof orgResourceGrant.$inferSelect)['resourceType'], OrgGrantableResourceType>>(),
      // Org agents
      contract<Same<Wire<OrgAgentView>, AdminOrgAgent>>(),
      contract<Same<Wire<Resolved<typeof getAdminAgent>>, AdminOrgAgent>>(),
      contract<Same<Wire<Resolved<typeof listAdminAgents>>, AdminOrgAgent[]>>(),
      contract<Same<Static<typeof createOrgAgentSchema>, CreateOrgAgentBody>>(),
      contract<Same<Static<typeof updateOrgAgentSchema>, UpdateOrgAgentBody>>(),
      contract<Same<Static<typeof localGroupAgentGrantsQuerySchema>, LocalGroupAgentGrantsQuery>>(),
      contract<Same<Resolved<typeof listLocalGroupAgentGrants>, GroupOrgAgentGrant[]>>(),
      contract<Same<Static<typeof connectionAgentGrantsQuerySchema>, ConnectionOrgAgentGrantsQuery>>(),
      contract<Same<Resolved<typeof listConnectionAgentGrants>, ConnectionOrgAgentGrant[]>>(),
      contract<Same<Resolved<typeof listMemberAgentAccess>, MemberOrgAgentAccess[]>>(),
      // Org provider connections
      contract<Same<Wire<OrgProviderConnectionView>, OrgProviderConnection>>(),
      contract<Same<Static<typeof createOrgConnectionBody>, CreateOrgProviderConnectionBody>>(),
      contract<Same<Static<typeof updateOrgConnectionBody>, UpdateOrgProviderConnectionBody>>(),
      contract<Same<Static<typeof testOrgConnectionBody>, TestOrgProviderConnectionBody>>(),
      contract<Same<Resolved<typeof testOrgProviderConnection>, OrgConnectionTestResult>>(),
      // Org MCP servers
      contract<Same<Wire<OrgMcpServerView>, OrgMcpServer>>(),
      contract<Same<Static<typeof createOrgMcpServerBody>, CreateOrgMcpServerBody>>(),
      contract<Same<Static<typeof updateOrgMcpServerBody>, UpdateOrgMcpServerBody>>(),
      contract<Same<Static<typeof testOrgMcpServerBody>, TestOrgMcpServerBody>>(),
      contract<Same<Resolved<typeof testOrgMcpServer>, OrgMcpServerTestResult>>(),
      // Org models
      contract<Same<Wire<OrgModelView>, OrgModel>>(),
      contract<Same<Wire<Resolved<typeof listOrgModels>>, OrgModel[]>>(),
      contract<Same<Wire<Resolved<typeof createOrgModels>>, OrgModel[]>>(),
      contract<Same<Wire<Resolved<typeof updateOrgModel>>, OrgModel>>(),
      contract<Same<Static<typeof createOrgModelsBodySchema>, CreateOrgModelsBody>>(),
      contract<Same<Static<typeof updateOrgModelBodySchema>, UpdateOrgModelBody>>(),
      contract<Same<Static<typeof testOrgModelBodySchema>, TestOrgModelBody>>(),
      contract<Same<Static<typeof orgModelCatalogQuerySchema>['providerConnectionId'], string>>(),
      contract<Same<Resolved<typeof listOrgModelCatalog>, OrgModelCatalogResult>>(),
      contract<Same<Resolved<typeof testOrgModel>, OrgModelTestResult>>(),
    ]
    expect(checks.every(Boolean)).toBe(true)
  })
})
