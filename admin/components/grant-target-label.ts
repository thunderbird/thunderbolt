/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { OrgAgentGrant } from '@shared/org-agents'

/** A grant target's group name, or `unknownGroup` when the group's name is gone (a retired SCIM group). */
export const grantTargetLabel = (target: OrgAgentGrant['target'], unknownGroup: string) =>
  (target.kind === 'local_group' ? target.name : target.displayName) || unknownGroup
