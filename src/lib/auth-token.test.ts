/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { setActiveLocale } from '@/i18n/active-locale'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import {
  captureAuthRequestLifetime,
  invalidateAuthRequests,
  isCurrentSessionToken,
  clearAuthToken,
  clearDeviceId,
  clearUserCacheSecret,
  getAuthenticatedHeaders,
  getAuthToken,
  getDeviceId,
  getUserCacheSecret,
  onAuthTokenChangedInOtherTab,
  setAuthToken,
} from './auth-token'

const authTokenKey = 'thunderbolt_auth_token'

/** Another tab's write, as the browser reports it: storage already holds `stored`, a later write's value when the event is late. */
const fireStorageEvent = (newValue: string | null, oldValue: string | null, key = authTokenKey, stored = newValue) => {
  if (key === authTokenKey) {
    if (stored === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, stored)
    }
  }
  window.dispatchEvent(
    new StorageEvent('storage', {
      key,
      newValue,
      oldValue,
      storageArea: localStorage,
    }),
  )
}

beforeAll(() => {
  if (typeof localStorage === 'undefined') {
    const store: Record<string, string> = {}
    Object.defineProperty(globalThis, 'localStorage', {
      value: {
        getItem: (k: string) => store[k] ?? null,
        setItem: (k: string, v: string) => {
          store[k] = v
        },
        removeItem: (k: string) => {
          delete store[k]
        },
      },
      writable: true,
    })
  }
})

beforeEach(() => {
  clearAuthToken()
  clearDeviceId()
  clearUserCacheSecret()
})

// Mirror the beforeEach cleanup so the last test's token can't leak into the
// next test file (AuthProvider's mount effect fires get-session on any token).
afterEach(() => {
  clearAuthToken()
  clearDeviceId()
  clearUserCacheSecret()
  setActiveLocale('en')
  localStorage.removeItem('thunderbolt_locale')
})

describe('auth-token', () => {
  describe('getAuthToken', () => {
    it('returns null when no token is stored', () => {
      expect(getAuthToken()).toBeNull()
    })

    it('returns token after setAuthToken', () => {
      setAuthToken('test-token-123')
      expect(getAuthToken()).toBe('test-token-123')
    })

    it('reads legacy bare tokens for the existing server', () => {
      localStorage.setItem(authTokenKey, 'legacy-token')
      expect(getAuthToken()).toBe('legacy-token')
    })

    it('does not read a token scoped to another server even before its settings arrive', () => {
      localStorage.setItem(authTokenKey, JSON.stringify({ token: 'other-token', cloudUrl: 'https://other.example/v1' }))
      expect(getAuthToken()).toBeNull()
    })

    it.each(['{', '{"token":"secret"}', '{"token":23,"cloudUrl":"https://test-api.local/v1"}'])(
      'refuses malformed credential records: %s',
      (raw) => {
        localStorage.setItem(authTokenKey, raw)
        expect(getAuthToken()).toBeNull()
      },
    )

    it('ignores shared credentials when another window changed servers before the storage event', () => {
      const settings = useLocalSettingsStore.getState()
      setAuthToken('old-token')
      const nextServer = 'https://other.example/v1'
      localStorage.setItem(
        'thunderbolt-local-settings',
        JSON.stringify({ state: { ...settings, cloudUrl: nextServer } }),
      )
      localStorage.setItem(authTokenKey, JSON.stringify({ token: 'next-token', cloudUrl: nextServer }))
      try {
        expect(getAuthToken()).toBeNull()
        expect(() => setAuthToken('late-old-token')).toThrow('The selected server changed')
        expect(JSON.parse(localStorage.getItem(authTokenKey)!)).toEqual({ token: 'next-token', cloudUrl: nextServer })
      } finally {
        useLocalSettingsStore.setState(settings)
      }
    })
  })

  describe('setAuthToken', () => {
    it('binds the server immediately when a bearer credential is issued', () => {
      useLocalSettingsStore.setState({
        cloudUrl: 'https://selected.example/v1',
        localMode: true,
        serverHasAuthenticated: false,
      })
      setAuthToken('issued-before-session-fetch')
      clearAuthToken()
      expect(useLocalSettingsStore.getState().serverHasAuthenticated).toBe(true)
    })

    it('stores token in localStorage', () => {
      setAuthToken('cached-token')
      expect(getAuthToken()).toBe('cached-token')
      expect(JSON.parse(localStorage.getItem(authTokenKey)!)).toEqual({
        token: 'cached-token',
        cloudUrl: useLocalSettingsStore.getState().cloudUrl,
      })
    })

    it('persists token until cleared', () => {
      setAuthToken('persisted-token')
      expect(getAuthToken()).toBe('persisted-token')
      clearAuthToken()
      expect(getAuthToken()).toBeNull()
    })
  })

  describe('clearAuthToken', () => {
    it('clears token', () => {
      setAuthToken('token-to-clear')
      expect(getAuthToken()).toBe('token-to-clear')
      clearAuthToken()
      expect(getAuthToken()).toBeNull()
    })

    it('clears token from localStorage', () => {
      setAuthToken('persistent-token')
      clearAuthToken()
      expect(getAuthToken()).toBeNull()
      setAuthToken('other')
      expect(getAuthToken()).toBe('other')
    })
  })

  describe('getUserCacheSecret', () => {
    it('returns 64-char hex', () => {
      expect(getUserCacheSecret()).toMatch(/^[0-9a-f]{64}$/)
    })

    it('returns the same secret across calls', () => {
      expect(getUserCacheSecret()).toBe(getUserCacheSecret())
    })

    it('differs from the device ID', () => {
      expect(getUserCacheSecret()).not.toBe(getDeviceId())
    })

    it('generates a new secret after clearUserCacheSecret', () => {
      const first = getUserCacheSecret()
      clearUserCacheSecret()
      const second = getUserCacheSecret()
      expect(second).toMatch(/^[0-9a-f]{64}$/)
      expect(second).not.toBe(first)
    })
  })

  describe('getAuthenticatedHeaders', () => {
    it('returns Authorization, X-Device-ID, and X-Device-Name when token and device ID exist', () => {
      setAuthToken('my-token')
      getDeviceId() // ensure device ID is created

      const headers = getAuthenticatedHeaders()

      expect(headers['Authorization']).toBe('Bearer my-token')
      expect(headers['X-Device-ID']).toBeTruthy()
      expect(headers['X-Device-Name']).toBeTruthy()
    })

    it('returns device headers but no Authorization when no auth token', () => {
      getDeviceId() // ensure device ID is created

      const headers = getAuthenticatedHeaders()

      expect(headers['Authorization']).toBeUndefined()
      expect(headers['X-Device-ID']).toBeTruthy()
      expect(headers['X-Device-Name']).toBeTruthy()
    })

    it('returns consistent device ID across calls', () => {
      const headers1 = getAuthenticatedHeaders()
      const headers2 = getAuthenticatedHeaders()

      expect(headers1['X-Device-ID']).toBe(headers2['X-Device-ID'])
    })

    describe('X-App-Version', () => {
      const env = import.meta.env as Record<string, unknown>
      let savedVersion: unknown

      beforeEach(() => {
        savedVersion = env.VITE_APP_VERSION
      })

      afterEach(() => {
        if (savedVersion === undefined) {
          delete env.VITE_APP_VERSION
        } else {
          env.VITE_APP_VERSION = savedVersion
        }
      })

      it('includes X-App-Version when VITE_APP_VERSION is set', () => {
        env.VITE_APP_VERSION = '7.8.9'
        expect(getAuthenticatedHeaders()['X-App-Version']).toBe('7.8.9')
      })

      it('omits X-App-Version when VITE_APP_VERSION is unset', () => {
        delete env.VITE_APP_VERSION
        expect(getAuthenticatedHeaders()['X-App-Version']).toBeUndefined()
      })
    })

    // The PowerSync connector cannot use the HTTP client, so this is the only
    // path carrying X-App-Language on token and CRUD-upload requests.
    it('returns X-App-Language from the active locale', () => {
      setActiveLocale('ja')

      expect(getAuthenticatedHeaders()['X-App-Language']).toBe('ja')
    })
  })
})

describe('onAuthTokenChangedInOtherTab', () => {
  it('fires listener when token rotates', () => {
    const listener = mock(() => {})
    const unsub = onAuthTokenChangedInOtherTab(listener)

    fireStorageEvent('new-token', 'old-token')

    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith('new-token', 'old-token')
    unsub()
  })

  it('fires listener when token is cleared (sign-out from another tab)', () => {
    const listener = mock(() => {})
    const unsub = onAuthTokenChangedInOtherTab(listener)

    fireStorageEvent(null, 'old-token')

    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith(null, 'old-token')
    unsub()
  })

  it('does not fire for unrelated storage keys', () => {
    const listener = mock(() => {})
    const unsub = onAuthTokenChangedInOtherTab(listener)

    fireStorageEvent('some-value', null, 'other_key')

    expect(listener).not.toHaveBeenCalled()
    unsub()
  })

  it('does not fire when new value equals old value', () => {
    const listener = mock(() => {})
    const unsub = onAuthTokenChangedInOtherTab(listener)

    fireStorageEvent('same-token', 'same-token')

    expect(listener).not.toHaveBeenCalled()
    unsub()
  })

  it.each([
    ['a removal', null, 'new-token'],
    ['a rotation', 'old-rotation', 'new-token'],
    ['a rotation after a removal', 'new-token', null],
  ])('does not fire for %s a later write has replaced', (_case, next, stored) => {
    const listener = mock(() => {})
    const unsub = onAuthTokenChangedInOtherTab(listener)

    fireStorageEvent(next, 'old-token', authTokenKey, stored)

    expect(listener).not.toHaveBeenCalled()
    unsub()
  })

  it('stops firing after unsubscribe', () => {
    const listener = mock(() => {})
    const unsub = onAuthTokenChangedInOtherTab(listener)
    unsub()

    fireStorageEvent('new-token', 'old-token')

    expect(listener).not.toHaveBeenCalled()
  })

  it('does not fire for events from sessionStorage', () => {
    const listener = mock(() => {})
    const unsub = onAuthTokenChangedInOtherTab(listener)

    window.dispatchEvent(
      new StorageEvent('storage', {
        key: authTokenKey,
        newValue: 'new-token',
        oldValue: 'old-token',
        storageArea: sessionStorage,
      }),
    )

    expect(listener).not.toHaveBeenCalled()
    unsub()
  })
})

describe('session bearer correlation', () => {
  it.each(['raw-token.signature', 'raw-token.signature%2Fwith%2Bencoding%3D', 'raw-token'])(
    'matches the raw session token to %s',
    (bearer) => {
      setAuthToken(bearer)
      expect(isCurrentSessionToken('raw-token')).toBe(true)
      expect(isCurrentSessionToken('different-account')).toBe(false)
    },
  )

  it.each([null, '', '%bad-encoding'])('does not match missing or malformed bearer %p', (bearer) => {
    if (bearer !== null) {
      setAuthToken(bearer)
    }
    expect(isCurrentSessionToken('raw-token')).toBe(false)
    expect(isCurrentSessionToken(undefined)).toBe(false)
  })

  it('invalidates cookie-only work before cleanup even with no bearer token', () => {
    const isCurrent = captureAuthRequestLifetime()
    expect(isCurrent()).toBe(true)
    invalidateAuthRequests()
    expect(isCurrent()).toBe(false)
    const afterReset = captureAuthRequestLifetime()
    clearAuthToken()
    expect(afterReset()).toBe(false)
  })
})
