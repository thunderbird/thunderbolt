/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { adminItemLink } from '../../components/use-resource-page-state'
import { mcpServerItemId, providerConnectionItemId } from '../org-connections/org-connection-ids'
import { connectionEditId, domainEditId } from '../sign-in-methods/sign-in-method-ids'
import { adminPaths } from '../../admin-paths'

const itemLinks: Record<string, (id: string) => ReturnType<typeof adminItemLink>> = {
  user: (id) => adminItemLink(adminPaths.members, id),
  local_group: (id) => adminItemLink(adminPaths.groups, id),
  identity_connection: (id) => adminItemLink(adminPaths.signInMethods, connectionEditId(id)),
  // SCIM events name the identity connection as their actor.
  scim_connection: (id) => adminItemLink(adminPaths.signInMethods, connectionEditId(id)),
  org_domain: (id) => adminItemLink(adminPaths.signInMethods, domainEditId(id)),
  org_agent: (id) => adminItemLink(adminPaths.agents, id),
  org_connection: (id) => adminItemLink(adminPaths.connections, providerConnectionItemId(id)),
  org_mcp_server: (id) => adminItemLink(adminPaths.connections, mcpServerItemId(id)),
  org_model: (id) => adminItemLink(adminPaths.models, id),
  org_skill: (id) => adminItemLink(adminPaths.skills, id),
  org_branding: (id) => adminItemLink(adminPaths.branding, id),
}

/**
 * A link that opens an audit event's actor or target on its own admin screen: a member, group,
 * connection, domain or org resource. Null for a type with no screen of its own.
 */
export const auditItemLink = (type: string, id: string) => (Object.hasOwn(itemLinks, type) ? itemLinks[type](id) : null)
