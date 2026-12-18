/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { render } from '@testing-library/react'
import { BrowserPermissionOverlay } from './browser-permission-overlay'

describe('BrowserPermissionOverlay', () => {
  it('renders nothing while no permission request is pending', () => {
    const { container } = render(<BrowserPermissionOverlay />)
    expect(container).toBeEmptyDOMElement()
  })
})
