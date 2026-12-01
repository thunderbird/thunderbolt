/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { HttpClient } from '@/lib/http'
import type { OrgCatalogModel, OrgCatalogModelsResponse, UpdateOrgCatalogModelBody } from '@shared/org-catalog-models'
import type { AdminApiHelpers } from './client'

const segment = encodeURIComponent

/** Calls for `admin/catalog-models`: the built-in models and their on/off switches, which apply to everyone. */
export const createOrgCatalogModelsApi = (http: HttpClient, { read }: AdminApiHelpers) => ({
  list: () => read<OrgCatalogModelsResponse>(http.get('admin/catalog-models')),
  update: (slug: string, body: UpdateOrgCatalogModelBody) =>
    read<OrgCatalogModel>(http.patch(`admin/catalog-models/${segment(slug)}`, { json: body })),
})
