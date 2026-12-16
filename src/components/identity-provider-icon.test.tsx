/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'bun:test'
import type { IdentityProviderVendor } from '@shared/identity-provider-vendor'
import { IdentityProviderIcon } from './identity-provider-icon'

const vendors: IdentityProviderVendor[] = ['entra', 'okta', 'auth0', 'google', 'keycloak', 'authentik']

describe('IdentityProviderIcon', () => {
  afterEach(cleanup)

  it.each(vendors)('draws %s as its own logo, sized by the caller and with no text to read out', (vendor) => {
    const { container } = render(<IdentityProviderIcon vendor={vendor} className="size-4" />)
    const svg = container.querySelector('svg')
    expect(svg).toHaveClass('size-4')
    expect(svg).not.toHaveClass('lucide-key-round')
    expect(svg?.textContent).toBe('')
  })

  it("lifts Keycloak's grey in dark mode", () => {
    const { container } = render(<IdentityProviderIcon vendor="keycloak" />)
    expect(container.querySelector('svg')).toHaveClass('dark:invert')
  })

  it.each([null, undefined, 'pingfederate', 'toString'])('falls back to a key for %p', (vendor) => {
    const { container } = render(<IdentityProviderIcon vendor={vendor as IdentityProviderVendor | null} />)
    expect(container.querySelector('svg')).toHaveClass('lucide-key-round', 'text-muted-foreground')
  })
})
