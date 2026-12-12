/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@/testing-library'
import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, test } from 'bun:test'
import { useCoveredByModal } from './use-covered-by-modal'

const addOverlay = (slot: string, attributes: Record<string, string>) => {
  const overlay = document.createElement('div')
  overlay.dataset.slot = slot
  Object.entries(attributes).forEach(([name, value]) => overlay.setAttribute(name, value))
  document.body.append(overlay)
  return overlay
}

/** Changes the DOM and lets the MutationObserver (a microtask) re-render the hook. */
const mutate = async <T>(change: () => T): Promise<T> => {
  let value: T | undefined
  await act(async () => {
    value = change()
  })
  return value as T
}

const renderCovered = (container: HTMLElement) => renderHook(() => useCoveredByModal({ current: container }))

describe('useCoveredByModal', () => {
  afterEach(() => {
    document.body.replaceChildren()
  })

  test('is true while a dialog overlay is open, and false once it closes', async () => {
    const container = document.body.appendChild(document.createElement('div'))
    const { result } = renderCovered(container)
    expect(result.current).toBe(false)

    const overlay = await mutate(() => addOverlay('dialog-overlay', { 'data-state': 'open' }))
    expect(result.current).toBe(true)

    await mutate(() => overlay.setAttribute('data-state', 'closed'))
    expect(result.current).toBe(false)
  })

  test('counts alert dialogs, sheets and drawers too', async () => {
    const container = document.body.appendChild(document.createElement('div'))
    const { result } = renderCovered(container)

    await mutate(() => addOverlay('drawer-overlay', { 'data-open': '' }))
    expect(result.current).toBe(true)
  })

  test('ignores the overlay of the dialog the container sits in, but not one stacked above it', async () => {
    const dialog = document.body.appendChild(document.createElement('div'))
    dialog.setAttribute('role', 'dialog')
    const container = dialog.appendChild(document.createElement('div'))
    addOverlay('dialog-overlay', { 'data-state': 'open' })
    const { result } = renderCovered(container)
    expect(result.current).toBe(false)

    await mutate(() => addOverlay('alert-dialog-overlay', { 'data-state': 'open' }))
    expect(result.current).toBe(true)
  })
})
