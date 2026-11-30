/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { adminItemLink } from '../../components/use-resource-page-state'
import { mcpServerItemId, providerConnectionItemId } from '../org-connections/org-connection-ids'
import { connectionEditId, domainEditId } from '../sign-in-methods/sign-in-method-ids'

const itemLinks: Record<string, (id: string) => ReturnType<typeof adminItemLink>> = {
  user: (id) => adminItemLink('/admin/members', id),
  local_group: (id) => adminItemLink('/admin/groups', id),
  identity_connection: (id) => adminItemLink('/admin/sign-in-methods', connectionEditId(id)),
  // SCIM events name the identity connection as their actor.
  scim_connection: (id) => adminItemLink('/admin/sign-in-methods', connectionEditId(id)),
  org_domain: (id) => adminItemLink('/admin/sign-in-methods', domainEditId(id)),
  org_agent: (id) => adminItemLink('/admin/agents', id),
  org_connection: (id) => adminItemLink('/admin/thunderbolt/connections', providerConnectionItemId(id)),
  org_mcp_server: (id) => adminItemLink('/admin/thunderbolt/connections', mcpServerItemId(id)),
  org_model: (id) => adminItemLink('/admin/thunderbolt/models', id),
  org_skill: (id) => adminItemLink('/admin/thunderbolt/skills', id),
}

/**
 * A link that opens an audit event's actor or target on its own admin screen: a member, group,
 * connection, domain or org resource. Null for a type with no screen of its own.
 */
export const auditItemLink = (type: string, id: string) => (Object.hasOwn(itemLinks, type) ? itemLinks[type](id) : null)
