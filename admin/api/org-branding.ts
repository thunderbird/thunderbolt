/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { HttpClient } from '@/lib/http'
import type { BrandingResponse, SaveBrandingBody } from '@shared/admin-api'
import type { AdminApiHelpers } from './client'

/** Calls for `admin/branding`: the org's stored branding and the download status of its fonts. */
export const createOrgBrandingApi = (http: HttpClient, { read }: AdminApiHelpers) => ({
  get: () => read<BrandingResponse>(http.get('admin/branding')),
  /** Replace the whole branding; answers with it as stored. An invalid value is a 422 `BRANDING_INVALID`. */
  update: (body: SaveBrandingBody) => read<BrandingResponse>(http.put('admin/branding', { json: body })),
})
