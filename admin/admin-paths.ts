/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

/** The full path of each admin screen. `admin-routes.tsx` mounts the same screens at relative segments. */
export const adminPaths = {
  members: '/admin/members',
  groups: '/admin/groups',
  agents: '/admin/agents',
  skills: '/admin/thunderbolt/skills',
  connections: '/admin/thunderbolt/connections',
  models: '/admin/thunderbolt/models',
  signInMethods: '/admin/sign-in-methods',
  auditLog: '/admin/audit-log',
  branding: '/admin/branding',
} as const
