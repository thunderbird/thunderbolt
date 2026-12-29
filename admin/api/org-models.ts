/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { HttpClient } from '@/lib/http'
import type {
  CreateOrgModelsBody,
  OrgModel,
  OrgModelCatalogResult,
  OrgModelPricesResponse,
  OrgModelTestResult,
  TestOrgModelBody,
  UpdateOrgModelBody,
} from '@shared/org-models'
import type { AdminApiHelpers } from './client'

const segment = encodeURIComponent

/** Calls for `admin/org-models`: the models on the org's connections. The catalog and test run on the server, with the stored key. */
export const createOrgModelsApi = (http: HttpClient, { read, send }: AdminApiHelpers) => ({
  /**
   * The models, the admin's stored pick (`null` for none), the effective default members get and the
   * model that replaces it while it is unusable.
   */
  list: () =>
    read<{
      items: OrgModel[]
      pickedModelId: string | null
      defaultModelId: string | null
      fallbackModelId: string | null
    }>(http.get('admin/org-models')),
  /** Add models on one connection; the answer holds them, created or already there. */
  create: (body: CreateOrgModelsBody) => read<{ items: OrgModel[] }>(http.post('admin/org-models', { json: body })),
  update: (id: string, body: UpdateOrgModelBody) =>
    read<OrgModel>(http.patch(`admin/org-models/${segment(id)}`, { json: body })),
  remove: (id: string) => send(http.delete(`admin/org-models/${segment(id)}`)),
  catalog: (providerConnectionId: string) =>
    read<OrgModelCatalogResult>(http.get('admin/org-models/catalog', { searchParams: { providerConnectionId } })),
  /** The price rows of a connection's provider, to prefill the price fields. */
  prices: (providerConnectionId: string) =>
    read<OrgModelPricesResponse>(http.get('admin/org-models/prices', { searchParams: { providerConnectionId } })),
  /** Check a model answers on a connection, and whether it takes tools. Changes nothing. */
  test: (body: TestOrgModelBody) => read<OrgModelTestResult>(http.post('admin/org-models/test', { json: body })),
})
