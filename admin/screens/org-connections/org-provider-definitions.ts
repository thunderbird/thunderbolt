/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { providerCatalog } from '@/providers/catalog'
import type { ProviderDefinition } from '@/providers/registry'
import {
  orgAdminCreatableProviderTypes,
  orgProviderDefaultUrls,
  type OrgAdminCreatableProviderType,
  type OrgProviderType,
} from '@shared/org-connections'

const defaultUrls: Partial<Record<OrgProviderType, string>> = orgProviderDefaultUrls

/** An org connection's view of a provider: admins hold keys, so sign-in is never offered. */
const orgDefinition = <Id extends OrgProviderType>(id: Id): ProviderDefinition<Id> => ({
  id,
  ...providerCatalog[id],
  oauth: false,
  defaultUrl: defaultUrls[id],
})

/** The providers an admin can create a connection for, in the picker's order. */
export const orgProviderDefinitions: readonly ProviderDefinition<OrgAdminCreatableProviderType>[] =
  orgAdminCreatableProviderTypes.map(orgDefinition)

/** The definition of a provider admins can create; undefined for any other. */
export const findCreatableDefinition = (
  provider: string,
): ProviderDefinition<OrgAdminCreatableProviderType> | undefined =>
  orgProviderDefinitions.find(({ id }) => id === provider)

/** A provider's definition, for any provider an org connection can use. */
export const getOrgProviderDefinition = (provider: OrgProviderType): ProviderDefinition<OrgProviderType> =>
  findCreatableDefinition(provider) ?? orgDefinition(provider)
