/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { mock } from 'bun:test'

/**
 * Replace the global `IntersectionObserver` with one the test drives. happy-dom ships a non-functional stub that never
 * fires. Each observer reports its target as `isIntersecting` when it starts observing, then reports again only when
 * the test calls `emit`. Returns every observer created, in order, and a restore function.
 *
 * @example
 * const visibility = controlIntersectionObserver()
 * // ...render...
 * await act(async () => visibility.observers[0].emit(true))
 * visibility.restore()
 */
export const controlIntersectionObserver = (isIntersecting = false) => {
  const original = globalThis.IntersectionObserver
  const observers: ControlledObserver[] = []

  class ControlledObserver implements IntersectionObserver {
    readonly disconnect = mock()
    readonly root = null
    readonly rootMargin: string
    readonly scrollMargin = '0px'
    readonly thresholds = []
    readonly takeRecords = () => []
    readonly unobserve = mock()
    private readonly callback: IntersectionObserverCallback
    private target?: Element

    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.callback = callback
      this.rootMargin = options?.rootMargin ?? ''
      observers.push(this)
    }

    observe(target: Element) {
      this.target = target
      this.emit(isIntersecting)
    }

    emit(isIntersecting: boolean) {
      this.callback([{ isIntersecting, target: this.target } as IntersectionObserverEntry], this)
    }
  }

  globalThis.IntersectionObserver = ControlledObserver
  return {
    observers,
    restore: () => {
      globalThis.IntersectionObserver = original
    },
  }
}

/**
 * Replace the global `IntersectionObserver` with a mock that reports the given intersection state synchronously when
 * an element is observed, so components gated on visibility reach their "on screen" state in tests. Returns a restore
 * function.
 *
 * @example
 * const restore = mockIntersectionObserver(true)
 * // ...render + assertions...
 * restore()
 */
export const mockIntersectionObserver = (isIntersecting = true): (() => void) =>
  controlIntersectionObserver(isIntersecting).restore
