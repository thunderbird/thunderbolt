/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { renderHook } from '@testing-library/react'
import { describe, expect, it } from 'bun:test'
import { useLastShown } from './use-last-shown'

describe('useLastShown', () => {
  it('keeps the last value once it turns null, and follows the next one at once', () => {
    const { result, rerender } = renderHook(({ value }: { value: string | null }) => useLastShown(value), {
      initialProps: { value: 'progress' as string | null },
    })
    expect(result.current).toBe('progress')

    rerender({ value: 'done' })
    expect(result.current).toBe('done')

    rerender({ value: null })
    expect(result.current).toBe('done')

    rerender({ value: 'confirm' })
    expect(result.current).toBe('confirm')
  })

  it('is null until it has shown something', () => {
    const { result } = renderHook(() => useLastShown<string>(null))
    expect(result.current).toBeNull()
  })
})
