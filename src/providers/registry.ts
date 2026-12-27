/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { defaultOtariOrigin, getOtariEndpoints } from '@/lib/otari-auth'
import { providerCatalog } from './catalog'
import { providerTypes, type ProviderCapability, type ProviderType } from './types'

/** A provider a connection form or picker offers. `Id` widens for lists the device's registry doesn't hold (the org's). */
export type ProviderDefinition<Id extends string = ProviderType> = {
  id: Id
  name: string
  capabilities: readonly ProviderCapability[]
  oauth: boolean
  requiresUrl: boolean
  defaultUrl?: string
}

const isProviderType = (id: string): id is ProviderType => (providerTypes as readonly string[]).includes(id)

const memberDefinition = (id: ProviderType): ProviderDefinition => ({
  id,
  ...providerCatalog[id],
  ...(id === 'otari' && { defaultUrl: getOtariEndpoints(defaultOtariOrigin).inference }),
})

/** The member's providers, in the picker's order. */
export const providerDefinitions: readonly ProviderDefinition[] = Object.keys(providerCatalog)
  .filter(isProviderType)
  .map(memberDefinition)

/** Capability metadata describes adapters available in this app, not account entitlements. */
export const getProviderDefinition = (provider: ProviderType): ProviderDefinition => {
  const definition = providerDefinitions.find(({ id }) => id === provider)
  if (!definition) {
    throw new Error(`Unknown provider: ${provider}`)
  }
  return definition
}
