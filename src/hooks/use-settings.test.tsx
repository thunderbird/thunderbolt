/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { updateSettings } from '@/dal'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { renderWithReactivity, waitForElement } from '@/test-utils/powersync-reactivity-test'
import { getClock } from '@/testing-library'
import '@testing-library/jest-dom'
import { act, cleanup, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { deserializeValue } from '@/lib/serialization'
import type { StringSettingHook } from './use-settings'
import { useSettings } from './use-settings'

const TestSettingsComponent = () => {
  const { testKey } = useSettings({ test_key: String })
  return <span data-testid="setting-value">{testKey.value ?? 'null'}</span>
}

/**
 * Tests for type safety guarantees of useSettings hook
 * These tests verify that the hook properly handles type safety,
 * particularly for boolean settings that should never return null
 */
describe('useSettings type safety', () => {
  describe('deserializeValue behavior', () => {
    it('should return null for undefined/null values', () => {
      expect(deserializeValue(undefined)).toBe(null)
      expect(deserializeValue(null)).toBe(null)
    })

    it('should deserialize boolean strings correctly', () => {
      expect(deserializeValue('true')).toBe(true)
      expect(deserializeValue('false')).toBe(false)
    })
  })
})

describe('useSettings reactivity', () => {
  beforeAll(async () => {
    await setupTestDatabase()
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  beforeEach(async () => {
    await resetTestDatabase()
  })

  afterEach(() => {
    cleanup()
  })

  it('updates when settings table changes', async () => {
    const db = getDb()
    await updateSettings(db, { test_key: 'initial' })

    const { triggerChange } = renderWithReactivity(<TestSettingsComponent />, {
      tables: ['settings'],
    })

    await waitForElement(() =>
      screen.queryByTestId('setting-value')?.textContent === 'initial' ? screen.getByTestId('setting-value') : null,
    )
    expect(screen.getByTestId('setting-value').textContent).toBe('initial')

    await updateSettings(db, { test_key: 'updated' })
    triggerChange(['settings'])

    await act(async () => {
      await getClock().runAllAsync()
    })

    expect(screen.getByTestId('setting-value').textContent).toBe('updated')
  })

  // No triggerChange below: the change notification's refetch can be cancelled by a later write.
  it('reflects its own write once setValue resolves', async () => {
    const db = getDb()
    await updateSettings(db, { distance_unit: 'imperial' })
    const hook = { current: null as StringSettingHook | null }
    const Probe = () => {
      hook.current = useSettings({ distance_unit: String }).distanceUnit
      return <span data-testid="setting-value">{hook.current.value ?? 'null'}</span>
    }
    renderWithReactivity(<Probe />, { tables: ['settings'] })
    await waitForElement(() =>
      screen.queryByTestId('setting-value')?.textContent === 'imperial' ? screen.getByTestId('setting-value') : null,
    )

    await act(async () => {
      await hook.current!.setValue('metric')
      await getClock().runAllAsync()
    })

    expect(hook.current!.isSaving).toBe(false)
    expect(screen.getByTestId('setting-value').textContent).toBe('metric')
  })

  it('reflects its own reset once reset resolves', async () => {
    const db = getDb()
    await updateSettings(db, { distance_unit: 'imperial' })
    const hook = { current: null as StringSettingHook | null }
    const Probe = () => {
      hook.current = useSettings({ distance_unit: String }).distanceUnit
      return <span data-testid="setting-value">{hook.current.value ?? 'null'}</span>
    }
    renderWithReactivity(<Probe />, { tables: ['settings'] })
    await waitForElement(() =>
      screen.queryByTestId('setting-value')?.textContent === 'imperial' ? screen.getByTestId('setting-value') : null,
    )

    await act(async () => {
      await hook.current!.reset()
      await getClock().runAllAsync()
    })

    expect(hook.current!.isSaving).toBe(false)
    expect(screen.getByTestId('setting-value').textContent).toBe('null')
  })

  it('keeps another key in the same query fresh when its own write lands', async () => {
    const db = getDb()
    await updateSettings(db, { distance_unit: 'imperial', temperature_unit: 'f' })
    const hook = { current: null as { distanceUnit: StringSettingHook; temperatureUnit: StringSettingHook } | null }
    const Probe = () => {
      hook.current = useSettings({ distance_unit: String, temperature_unit: String })
      return (
        <span data-testid="setting-value">{`${hook.current.distanceUnit.value}/${hook.current.temperatureUnit.value}`}</span>
      )
    }
    renderWithReactivity(<Probe />, { tables: ['settings'] })
    await waitForElement(() =>
      screen.queryByTestId('setting-value')?.textContent === 'imperial/f' ? screen.getByTestId('setting-value') : null,
    )

    // A direct write whose refetch the next mutation would cancel.
    await updateSettings(db, { temperature_unit: 'c' })
    await act(async () => {
      await hook.current!.distanceUnit.setValue('metric')
      await getClock().runAllAsync()
    })

    expect(screen.getByTestId('setting-value').textContent).toBe('metric/c')
  })
})
