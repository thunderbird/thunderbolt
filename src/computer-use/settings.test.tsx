/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@/testing-library'
import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import * as platform from '@/lib/platform'
import * as tauri from '@tauri-apps/api/core'
import { ComputerUseSettings } from './settings'
import { disconnectComputerUse, useComputerUseStore } from './connection'

describe('NOCA desktop settings', () => {
  afterEach(cleanup)
  it('does not show or dial the controller on web/mobile', () => {
    const desktop = spyOn(platform, 'isTauriDesktop').mockReturnValue(false)
    const invoke = spyOn(tauri, 'invoke')
    try {
      render(<ComputerUseSettings />)
      expect(screen.queryByRole('heading', { name: 'Local computer use (experimental)' })).toBeNull()
      expect(invoke).not.toHaveBeenCalled()
    } finally {
      invoke.mockRestore()
      desktop.mockRestore()
    }
  })
  it('connects to the setup helper only after clicking, without passing or storing credentials', async () => {
    const desktop = spyOn(platform, 'isTauriDesktop').mockReturnValue(true)
    const mac = spyOn(platform, 'isMacDesktop').mockReturnValue(true)
    const invoke = spyOn(tauri, 'invoke').mockImplementation(
      async (command) => (command === 'noca_connect_installed' ? 73 : undefined) as never,
    )
    try {
      render(<ComputerUseSettings />)
      expect(invoke).not.toHaveBeenCalled()
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Connect to installed NOCA' }))
      })
      expect(invoke).toHaveBeenLastCalledWith('noca_connect_installed')
      expect(useComputerUseStore.getState()).toEqual({
        connection: { origin: 'https://localhost:8000', generation: 73 },
      })
      expect(screen.getByRole('button', { name: 'Disconnect computer use' })).toBeVisible()
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Disconnect computer use' }))
      })
      expect(useComputerUseStore.getState()).toEqual({ connection: null })
    } finally {
      await disconnectComputerUse()
      invoke.mockRestore()
      mac.mockRestore()
      desktop.mockRestore()
    }
  })

  it('connects only after submitting the form, and disconnects without retaining credentials', async () => {
    const desktop = spyOn(platform, 'isTauriDesktop').mockReturnValue(true)
    const invoke = spyOn(tauri, 'invoke').mockImplementation(
      async (command) => (command === 'noca_connect' ? 42 : undefined) as never,
    )
    try {
      render(<ComputerUseSettings />)
      expect(invoke).not.toHaveBeenCalled()
      fireEvent.change(screen.getByLabelText('Controller bearer token'), { target: { value: 'mock-token' } })
      fireEvent.change(screen.getByLabelText('Trusted CA certificate (PEM)'), { target: { value: 'mock-ca' } })
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Connect computer use' }))
      })
      expect(screen.getByRole('button', { name: 'Disconnect computer use' })).toBeVisible()
      expect(invoke).toHaveBeenCalledWith('noca_connect', {
        origin: 'https://localhost:8000',
        token: 'mock-token',
        caPem: 'mock-ca',
      })
      expect(useComputerUseStore.getState()).toEqual({
        connection: { origin: 'https://localhost:8000', generation: 42 },
      })
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Disconnect computer use' }))
      })
      expect(screen.getByRole('button', { name: 'Connect computer use' })).toBeVisible()
      expect(useComputerUseStore.getState()).toEqual({ connection: null })
      expect(screen.getByLabelText('Controller bearer token')).toHaveValue('')
    } finally {
      await disconnectComputerUse()
      invoke.mockRestore()
      desktop.mockRestore()
    }
  })
})
