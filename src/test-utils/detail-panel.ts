/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { fireEvent } from '@testing-library/react'

/**
 * Finishes the desktop detail panel's slide-out. happy-dom never runs CSS transitions, so a closed
 * panel keeps its content (inert and hidden) until this fires the `transitionend` it waits for.
 */
export const finishDetailPanelClose = () =>
  fireEvent(
    document.querySelector('[data-slot="slide-in-panel"]')!,
    Object.assign(new Event('transitionend', { bubbles: true }), { propertyName: 'width' }),
  )
