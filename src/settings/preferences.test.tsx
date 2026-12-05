/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { unitDefaultsForRegion } from '@/i18n/region-units'
import { clearAllKeys, generateAK, storeAK, storeDEK, wrapDEK, generateDEK } from '@/crypto'
import { getSettingsRecords, updateSettings } from '@/dal'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { agentsTable, chatThreadsTable } from '@/db/tables'
import { exportFormat, exportSchemaVersion } from '@/dal/export'
import { customRowToAgent } from '@/dal/agents'
import { canManageAgent } from '@/components/settings/agents/agent-permissions'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { reconcileDefaults } from '@/lib/reconcile-defaults'
import { getClock } from '@/testing-library'
import { createMockAuthClient } from '@/test-utils/auth-client'
import { createTestProvider } from '@/test-utils/test-provider'
import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { type ReactNode } from 'react'

// Per docs/internals/development/testing.md: do NOT mock shared modules. All app-internal hooks
// (useSettings, useSyncEnabledToggle, etc.) use their real implementations and run
// against the test DB / mock HTTP client provided by createTestProvider.
// `posthog-js` is already globally mocked by src/testing-library.ts.

import { SignInModalProvider } from '@/contexts'
import type { AuthClient } from '@/contexts'
import PreferencesSettingsPage, { initialPreferencesState, preferencesReducer } from './preferences'

const anonSession = {
  user: { id: 'anon-1', email: '', name: '', isAnonymous: true },
}

const authedSession = {
  user: { id: 'user-1', email: 'a@b.com', name: 'Alice', isAnonymous: false },
}
const originalCloudUrl = useLocalSettingsStore.getState().cloudUrl

afterEach(() => {
  useLocalSettingsStore.setState({ cloudUrl: originalCloudUrl })
})

const renderPage = (authClient: AuthClient, isStandalone = () => false) => {
  const TestProvider = createTestProvider({ authClient })
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <TestProvider>
      <SignInModalProvider>{children}</SignInModalProvider>
    </TestProvider>
  )
  return render(<PreferencesSettingsPage isStandalone={isStandalone} />, { wrapper: Wrapper })
}

describe('PreferencesSettingsPage — sync toggle gating', () => {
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

  it('keeps local backup and reset controls available without an account', () => {
    useLocalSettingsStore.setState({ cloudUrl: '' })
    renderPage(createMockAuthClient({ session: null }))

    expect(screen.getByRole('button', { name: 'Export Your Data' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Import Your Data' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reset Database' })).toBeInTheDocument()
    expect(screen.getByPlaceholderText('City or region')).toBeInTheDocument()
  })

  it('says why the export file could not be saved, in plain words', async () => {
    const objectUrls = spyOn(URL, 'createObjectURL').mockImplementation(() => {
      throw new Error('No space left on device (os error 28)')
    })
    const consoleError = spyOn(console, 'error').mockImplementation(() => {})
    try {
      renderPage(createMockAuthClient({ session: null }))

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Export Your Data' }))
        await getClock().runAllAsync()
      })

      expect(await screen.findByRole('alert')).toHaveTextContent('There is not enough free space on this device.')
    } finally {
      objectUrls.mockRestore()
      consoleError.mockRestore()
    }
  })

  it('offers Otari as a default-off preview feature that can be toggled and reset', async () => {
    renderPage(createMockAuthClient({ session: null }))
    const toggle = screen.getByRole('switch', { name: 'Otari' })
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    await act(async () => {
      await getClock().runAllAsync()
    })
    expect(toggle).toBeChecked()
    expect(
      (await getSettingsRecords(getDb(), ['experimental_feature_otari'])).find(
        (setting) => setting.key === 'experimental_feature_otari',
      )?.value,
    ).toBe('true')
    fireEvent.click(toggle)
    await act(async () => {
      await getClock().runAllAsync()
    })
    expect(toggle).not.toBeChecked()
    expect(
      (await getSettingsRecords(getDb(), ['experimental_feature_otari'])).find(
        (setting) => setting.key === 'experimental_feature_otari',
      )?.value,
    ).toBe('false')
  })

  it('imports an agent without an account as manageable local data', async () => {
    useLocalSettingsStore.setState({ cloudUrl: '' })
    const { container } = renderPage(createMockAuthClient({ session: null }))
    const backup = new File(
      [
        JSON.stringify({
          format: exportFormat,
          schemaVersion: exportSchemaVersion,
          tables: {
            agents: [
              {
                id: 'restored-agent',
                name: 'Restored agent',
                type: 'remote-acp',
                transport: 'websocket',
                url: 'wss://local-agent.example/ws',
                userId: 'previous-owner',
              },
            ],
          },
        }),
      ],
      'backup.json',
      { type: 'application/json' },
    )

    await act(async () => {
      fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [backup] } })
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    })
    expect(
      await screen.findByText('Imported 1 row. The app may take a moment to reflect new chats.'),
    ).toBeInTheDocument()

    const restored = await getDb().select().from(agentsTable).get()
    expect(restored?.userId).toBeNull()
    expect(canManageAgent(customRowToAgent(restored!), null)).toBe(true)
    expect(container.querySelector('#import-data-success')).toBeInTheDocument()
  })

  const overLimitNotice = 'Memory is over the limit. You can shorten it in Settings → Memory.'
  it.each([
    { memory: 'x'.repeat(6145), notice: overLimitNotice },
    // Escaping makes this one too long for the model below 6 KiB.
    { memory: '<'.repeat(2000), notice: overLimitNotice },
    // Over the 24 KiB Compact input bound: the same notice, since it names no action.
    { memory: 'x'.repeat(25_000), notice: overLimitNotice },
    { memory: 'Prefers tea.', notice: null },
  ])(
    'keeps imported memory intact and says where to shorten it when it is over the limit',
    async ({ memory, notice }) => {
      useLocalSettingsStore.setState({ cloudUrl: '' })
      const { container } = renderPage(createMockAuthClient({ session: null }))
      const backup = new File(
        [
          JSON.stringify({
            format: exportFormat,
            schemaVersion: exportSchemaVersion,
            tables: { settings: [{ key: 'memory_content', value: memory }] },
          }),
        ],
        'backup.json',
        { type: 'application/json' },
      )
      await act(async () => {
        fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [backup] } })
      })
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Import' }))
      })
      const status = await screen.findByText(/^Imported 1 row\./)
      expect(status.textContent?.includes('Memory is over the limit')).toBe(notice !== null)
      if (notice) {
        expect(status.textContent).toContain(notice)
      }
      const stored = await getSettingsRecords(getDb(), ['memory_content'])
      expect(stored.find((setting) => setting.key === 'memory_content')?.value).toBe(memory)
    },
  )

  const chatFile = (user: { id: string; email: string | null }) =>
    new File(
      [
        JSON.stringify({
          format: exportFormat,
          schemaVersion: exportSchemaVersion,
          kind: 'chat',
          user,
          tables: {
            chat_threads: [{ id: 'thread-1', title: 'Trip plan', deletedAt: null }],
            chat_messages: [
              { id: 'm1', chatThreadId: 'thread-1', role: 'user', parentId: null, deletedAt: null },
              { id: 'm2', chatThreadId: 'thread-1', role: 'assistant', parentId: 'm1', deletedAt: null },
            ],
          },
        }),
      ],
      'chat.json',
      { type: 'application/json' },
    )

  const pickAndImport = async (container: HTMLElement, file: File) => {
    await act(async () => {
      fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } })
    })
    expect(screen.getByText('Import this chat?')).toBeInTheDocument()
    expect(screen.getByText(/This file contains the chat “Trip plan” with 2 messages\./)).toBeInTheDocument()
  }

  it('replaces a chat exported by this account, in one sentence', async () => {
    const { container } = renderPage(createMockAuthClient({ session: authedSession }))
    await pickAndImport(container, chatFile({ id: authedSession.user.id, email: authedSession.user.email }))

    expect(
      screen.getByText(/it's updated with the file's version and synced to your other devices\./),
    ).toBeInTheDocument()
    expect(screen.queryByText(/adds a copy/)).not.toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    })
    expect(await screen.findByText('Imported the chat “Trip plan”.')).toBeInTheDocument()
    expect((await getDb().select().from(chatThreadsTable)).map((row) => row.id)).toEqual(['thread-1'])
  })

  it('says nothing about memory for a chat file, even when the account already holds oversized memory', async () => {
    await updateSettings(getDb(), { memory_content: 'x'.repeat(7000) })
    const { container } = renderPage(createMockAuthClient({ session: authedSession }))
    await pickAndImport(container, chatFile({ id: authedSession.user.id, email: authedSession.user.email }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    })
    expect(await screen.findByText('Imported the chat “Trip plan”.')).toBeInTheDocument()
  })

  it('copies a chat from another account and says only that', async () => {
    const { container } = renderPage(createMockAuthClient({ session: authedSession }))
    await pickAndImport(container, chatFile({ id: 'other-user', email: 'other@example.com' }))

    expect(screen.getByText(/Importing it adds a copy of this chat\./)).toBeInTheDocument()
    expect(screen.getByText('This chat was exported by a different account (other@example.com).')).toBeInTheDocument()
    expect(screen.queryByText(/it's updated/)).not.toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    })
    expect(await screen.findByText('Imported a copy of the chat “Trip plan”.')).toBeInTheDocument()
    expect((await getDb().select().from(chatThreadsTable)).map((row) => row.id)).not.toContain('thread-1')
  })

  it('copies a chat imported while signed out, even one exported signed out', async () => {
    const { container } = renderPage(createMockAuthClient({ session: null }))
    await pickAndImport(container, chatFile({ id: '', email: null }))

    expect(screen.getByText(/Importing it adds a copy of this chat\./)).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    })
    expect(await screen.findByText('Imported a copy of the chat “Trip plan”.')).toBeInTheDocument()
  })

  it('asks for a server when enabling cloud proxy in standalone mode', async () => {
    useLocalSettingsStore.setState({ cloudUrl: '' })
    renderPage(createMockAuthClient({ session: null }))

    fireEvent.click(screen.getByRole('switch', { name: 'Use Cloud Proxy' }))

    expect(await screen.findByRole('heading', { name: 'Connect your account' })).toBeInTheDocument()
  })

  it('shows Sign In button and no sync toggle for anonymous users', () => {
    const authClient = createMockAuthClient({ session: anonSession })
    renderPage(authClient)

    expect(screen.getByRole('button', { name: 'Sign In' })).toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: /sync this device/i })).not.toBeInTheDocument()
  })

  it('shows sync toggle and no Sign In button for authenticated (non-anonymous) users', () => {
    const authClient = createMockAuthClient({ session: authedSession })
    renderPage(authClient)

    expect(screen.queryByRole('button', { name: 'Sign In' })).toBeNull()
    expect(screen.getByText('Sync This Device With Cloud')).toBeInTheDocument()
  })

  describe('with the sync preference on (THU-981)', () => {
    beforeEach(() => {
      useLocalSettingsStore.setState({ cloudUrl: 'https://cloud.example.com/v1', syncEnabled: true })
    })

    afterEach(async () => {
      await clearAllKeys()
      useLocalSettingsStore.setState({ syncEnabled: false })
    })

    it('shows sync as off and hides the recovery phrase section when the keyring is gone', async () => {
      await clearAllKeys()
      renderPage(createMockAuthClient({ session: authedSession }))
      // The re-enrollment prompt opens the wizard on its own; dismiss it, as a user would.
      await act(async () => getClock().runAllAsync())
      const wizard = screen.getByRole('dialog', { name: 'Set up encrypted sync' })
      fireEvent.click(within(wizard).getByRole('button', { name: 'Close' }))
      await act(async () => getClock().runAllAsync())

      expect(screen.getByRole('switch', { name: 'Sync This Device With Cloud' })).not.toBeChecked()
      expect(screen.queryByText('Change Recovery Phrase')).toBeNull()
    })

    it('shows sync as on and offers the recovery phrase section when the device holds its keys', async () => {
      const ak = await generateAK()
      await storeAK(ak, { keyVersion: null, primaryKeyId: '0' })
      await storeDEK('0', await wrapDEK(await generateDEK(true), ak, '0'))
      renderPage(createMockAuthClient({ session: authedSession }))
      await act(async () => getClock().runAllAsync())

      expect(screen.getByRole('switch', { name: 'Sync This Device With Cloud' })).toBeChecked()
      expect(screen.getAllByText('Change Recovery Phrase').length).toBeGreaterThan(0)
    })
  })

  it('shows the cloud proxy setting in Network immediately above Data', () => {
    const authClient = createMockAuthClient({ session: authedSession })
    renderPage(authClient)

    const sectionTitles = screen.getAllByRole('heading').map((heading) => heading.textContent)
    const networkIndex = sectionTitles.indexOf('Network')

    expect(screen.getByRole('switch', { name: 'Use Cloud Proxy' })).toBeInTheDocument()
    expect(sectionTitles[networkIndex + 1]).toBe('Data')
  })

  it('shows Delete All Local Data for anonymous users (R-23)', () => {
    const authClient = createMockAuthClient({ session: anonSession })
    renderPage(authClient)

    expect(screen.getByText('Delete All Local Data')).toBeInTheDocument()
  })

  it('hides Delete My Account for anonymous users (no real account exists to delete)', () => {
    const authClient = createMockAuthClient({ session: anonSession })
    renderPage(authClient)

    expect(screen.queryByText('Delete My Account')).toBeNull()
  })

  it('shows Delete My Account for authenticated (non-anonymous) users', () => {
    const authClient = createMockAuthClient({ session: authedSession })
    renderPage(authClient)

    expect(screen.getByText('Delete My Account')).toBeInTheDocument()
  })
})

describe('PreferencesSettingsPage — cloud proxy switch', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(async () => {
    await resetTestDatabase()
    localStorage.removeItem('proxy_enabled')
  })
  afterEach(() => {
    cleanup()
    localStorage.removeItem('proxy_enabled')
  })

  it('never describes the enabled Cloud Proxy switch with missing tooltip content', async () => {
    renderPage(createMockAuthClient({ session: authedSession }), () => true)
    const toggle = screen.getByRole('switch', { name: 'Use Cloud Proxy' })
    await act(async () => {
      toggle.focus()
      fireEvent.pointerMove(toggle.parentElement!, { pointerType: 'mouse' })
      await getClock().tickAsync(1000)
    })
    expect(toggle).not.toHaveAttribute('aria-describedby')
    expect(toggle.parentElement).not.toHaveAttribute('aria-describedby')
  })

  it('describes the disabled Cloud Proxy wrapper with existing tooltip content', async () => {
    renderPage(createMockAuthClient({ session: null }))
    const toggle = screen.getByRole('switch', { name: 'Use Cloud Proxy' })
    const wrapper = toggle.parentElement!
    await act(async () => {
      wrapper.focus()
      await getClock().tickAsync(1000)
    })
    const description = wrapper.getAttribute('aria-describedby')
    expect(description).toBeTruthy()
    expect(document.getElementById(description!)).toHaveTextContent(
      'Proxying is required in the web app to bypass browser CORS restrictions.',
    )
  })

  it('shows persisted ON, allows signed-out OFF, and gates enabling without changing web routing', () => {
    localStorage.setItem('proxy_enabled', 'true')
    const signedOut = renderPage(createMockAuthClient({ session: null }), () => true)
    const toggle = screen.getByRole('switch', { name: 'Use Cloud Proxy' })

    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(toggle).toBeEnabled()
    toggle.focus()
    fireEvent.click(toggle)
    const disabledToggle = screen.getByRole('switch', { name: 'Use Cloud Proxy' })
    expect(disabledToggle === toggle).toBe(true)
    expect(disabledToggle).toHaveFocus()
    expect(disabledToggle.getAttribute('aria-checked')).toBe('false')
    expect(localStorage.getItem('proxy_enabled')).not.toBe('true')
    expect(disabledToggle).toBeDisabled()
    fireEvent.click(disabledToggle)
    expect(localStorage.getItem('proxy_enabled')).not.toBe('true')
    signedOut.unmount()

    const signedIn = renderPage(createMockAuthClient({ session: authedSession }), () => true)
    const authenticatedToggle = screen.getByRole('switch', { name: 'Use Cloud Proxy' })
    expect(authenticatedToggle.getAttribute('aria-checked')).toBe('false')
    expect(authenticatedToggle).toBeEnabled()
    fireEvent.click(authenticatedToggle)
    expect(localStorage.getItem('proxy_enabled')).toBe('true')
    fireEvent.click(authenticatedToggle)
    expect(localStorage.getItem('proxy_enabled')).not.toBe('true')
    signedIn.unmount()

    localStorage.setItem('proxy_enabled', 'false')
    renderPage(createMockAuthClient({ session: null }))
    const webToggle = screen.getByRole('switch', { name: 'Use Cloud Proxy' })
    expect(webToggle.getAttribute('aria-checked')).toBe('true')
    expect(webToggle).toBeDisabled()
  })
})

describe('PreferencesSettingsPage — Localization layout', () => {
  beforeAll(async () => {
    await setupTestDatabase()
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  // Reconciled defaults, fresh per test: one test below writes unit settings,
  // and the next asserts they are unset.
  beforeEach(async () => {
    await resetTestDatabase()
    await reconcileDefaults(getDb())
  })

  afterEach(() => {
    cleanup()
  })

  it('orders the Localization section Location → Language → Distance', () => {
    renderPage(createMockAuthClient({ session: authedSession }))

    const [location, language, distance] = ['Location', 'Language', 'Distance'].map((label) => screen.getByText(label))

    expect(location.compareDocumentPosition(language) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(language.compareDocumentPosition(distance) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('shows no unit until one is seeded, rather than a US default', async () => {
    // `useUnitDefaults` seeds asynchronously and is not mounted here, so this is
    // the state an existing user with unset units sees while the write lands.
    // Blank is honest; "Imperial (mi)" to a German user is not.
    renderPage(createMockAuthClient({ session: authedSession }))
    await act(async () => {
      await getClock().runAllAsync()
    })

    expect(screen.getByLabelText('Distance unit')).toHaveTextContent('')
    expect(screen.getByLabelText('Temperature unit')).toHaveTextContent('')
    expect(screen.getByLabelText('Time format')).toHaveTextContent('')
  })

  it('clears every stored location key on reset, country code included', async () => {
    // Guards the whole group rather than the three original keys: the country
    // code is what `regionForUnitDefaults` reads first, so a survivor here
    // re-seeds units from a location the user just cleared. Any future location
    // key added to `handleSelectLocation` should be added below too.
    const locationKeys = ['location_name', 'location_lat', 'location_lng', 'location_country_code', 'location_id']
    await updateSettings(getDb(), {
      location_name: 'Berlin, Berlin, Germany',
      location_lat: '52.52',
      location_lng: '13.405',
      location_country_code: 'DE',
      location_id: '2950159',
    })

    renderPage(createMockAuthClient({ session: authedSession }))
    await act(async () => {
      await getClock().runAllAsync()
    })

    // Reset lives behind the modified-underline popover, so open it first.
    fireEvent.click(screen.getByText('Location'))
    await act(async () => {
      fireEvent.click(screen.getByText('Reset to Default'))
      await getClock().runAllAsync()
    })

    const stored = await getSettingsRecords(getDb(), locationKeys)
    expect(stored.map((setting) => setting.value)).toEqual([null, null, null, null, null])
  })

  it('offers no Date Format row', () => {
    renderPage(createMockAuthClient({ session: authedSession }))

    expect(screen.queryByText('Date Format')).toBeNull()
  })

  it('labels the stored units through Intl rather than a fetched catalogue', async () => {
    // These strings used to arrive as English from a backend JSON, so they never
    // passed through a catalogue at all. Names come from the catalogue now and
    // symbols from CLDR.
    await updateSettings(getDb(), { distance_unit: 'metric', temperature_unit: 'c', time_format: '24h' })

    renderPage(createMockAuthClient({ session: authedSession }))
    await act(async () => {
      await getClock().runAllAsync()
    })

    expect(screen.getByLabelText('Distance unit')).toHaveTextContent('Metric (km)')
    expect(screen.getByLabelText('Temperature unit')).toHaveTextContent('Celsius (°C)')
    // A rendered example, not the stored '24h' token.
    expect(screen.getByLabelText('Time format')).toHaveTextContent('13:30')
  })
})

describe('PreferencesSettingsPage — text fields commit on Enter', () => {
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

  // A reload fires no blur, so a field that only saves on blur loses what was
  // typed unless Enter commits it too. happy-dom has no implicit submission, so
  // the test pins its precondition (a form with no submit button and a single
  // field) and submits directly; the browser's Enter → submit path is covered by
  // e2e/consumer-qa-087a1147.spec.ts.
  const typeAndSubmit = async (input: HTMLElement, value: string) => {
    input.focus()
    fireEvent.change(input, { target: { value } })
    const form = input.closest('form')
    expect(form?.elements).toHaveLength(1)
    await act(async () => {
      fireEvent.submit(form!)
      await getClock().runAllAsync()
    })
  }

  it('saves the preferred name when Enter is pressed', async () => {
    renderPage(createMockAuthClient({ session: authedSession }))
    const input = screen.getByPlaceholderText('Your name')

    await typeAndSubmit(input, 'Bobby')

    expect(document.activeElement).not.toBe(input)
    const [stored] = await getSettingsRecords(getDb(), ['preferred_name'])
    expect(stored?.value).toBe('Bobby')
  })

  it('saves the typed location when Enter is pressed', async () => {
    useLocalSettingsStore.setState({ cloudUrl: '' })
    renderPage(createMockAuthClient({ session: null }))

    await typeAndSubmit(screen.getByRole('textbox', { name: 'Location' }), 'Lisbon')

    const [stored] = await getSettingsRecords(getDb(), ['location_name'])
    expect(stored?.value).toBe('Lisbon')
  })
})

describe('preferencesReducer — location-driven suggestions', () => {
  const countryUnits = unitDefaultsForRegion('DE')

  it('defers the language prompt until the units prompt is answered', () => {
    const suggested = preferencesReducer(initialPreferencesState, {
      type: 'SUGGEST_LOCATION_DEFAULTS',
      payload: { countryUnits, language: 'de' },
    })

    expect(suggested.localizationDialogOpen).toBe(true)
    expect(suggested.languageDialogOpen).toBe(false)

    const afterUnits = preferencesReducer(suggested, { type: 'CLOSE_LOCALIZATION_DIALOG' })

    expect(afterUnits.localizationDialogOpen).toBe(false)
    expect(afterUnits.languageDialogOpen).toBe(true)
    expect(afterUnits.pendingLanguage).toBe('de')
  })

  it('prompts for the language immediately when there are no units to suggest', () => {
    const suggested = preferencesReducer(initialPreferencesState, {
      type: 'SUGGEST_LOCATION_DEFAULTS',
      payload: { countryUnits: null, language: 'ja' },
    })

    expect(suggested.languageDialogOpen).toBe(true)
  })

  it('does not chain a language prompt when the location suggests none', () => {
    const suggested = preferencesReducer(initialPreferencesState, {
      type: 'SUGGEST_LOCATION_DEFAULTS',
      payload: { countryUnits, language: null },
    })

    expect(preferencesReducer(suggested, { type: 'CLOSE_LOCALIZATION_DIALOG' }).languageDialogOpen).toBe(false)
  })
})
