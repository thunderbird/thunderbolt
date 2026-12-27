/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { isOrgDeploymentUrlProvider, orgProviderTypes } from '@shared/org-connections'
import { deploymentProviders } from './deployment-providers'

describe('deploymentProviders', () => {
  it('lets admins change a connection URL exactly where the env supplies one', () => {
    for (const provider of orgProviderTypes) {
      const entry = (deploymentProviders as Record<string, { urlVar: string | null }>)[provider]
      expect(isOrgDeploymentUrlProvider(provider)).toBe(entry !== undefined && entry.urlVar !== null)
    }
  })
})
