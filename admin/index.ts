/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { queryClient } from '@/lib/query-client'
import { setAdminQueryDefaults } from './api/admin-http'

setAdminQueryDefaults(queryClient)

export { default } from './admin-routes'
export { AdminSidebar } from './admin-sidebar'
