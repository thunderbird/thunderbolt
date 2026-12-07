/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { GroupSource } from '@shared/admin-api'
import { StatusBadge } from '../../components/status-badge'

/** For a synced group, a badge naming the connection it comes from; nothing for the org's own. */
export const GroupSourceBadge = ({ source }: { source: GroupSource }) =>
  source.kind === 'scim' ? <StatusBadge tone="neutral">{source.connection.name}</StatusBadge> : null
