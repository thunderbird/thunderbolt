/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { getClock } from '@/testing-library'
import {
  deleteIndexedDbDatabase,
  deleteOpfsFile,
  hasIndexedDbDatabase,
  hasOpfsFile,
  isAndroidPlatform,
  isIndexedDbAvailable,
  isPrPreview,
  isTouchPlatform,
  parseUserAgent,
  prPreviewHostRegex,
} from './platform'

describe('prPreviewHostRegex', () => {
  it('matches thunderbolt-pr-{number}.onrender.com hostnames', () => {
    expect(prPreviewHostRegex.test('thunderbolt-pr-368.onrender.com')).toBe(true)
    expect(prPreviewHostRegex.test('thunderbolt-pr-1.onrender.com')).toBe(true)
    expect(prPreviewHostRegex.test('thunderbolt-pr-9999.onrender.com')).toBe(true)
  })

  it('rejects non-matching hostnames', () => {
    expect(prPreviewHostRegex.test('thunderbolt.onrender.com')).toBe(false)
    expect(prPreviewHostRegex.test('thunderbolt-pr.onrender.com')).toBe(false)
    expect(prPreviewHostRegex.test('thunderbolt-pr-368x.onrender.com')).toBe(false)
    expect(prPreviewHostRegex.test('localhost')).toBe(false)
    expect(prPreviewHostRegex.test('')).toBe(false)
  })
})

describe('isPrPreview', () => {
  const originalLocation = window.location

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      value: originalLocation,
      configurable: true,
      writable: true,
    })
  })

  it('returns true when hostname matches PR preview pattern', () => {
    Object.defineProperty(window, 'location', {
      value: { ...originalLocation, hostname: 'thunderbolt-pr-368.onrender.com' },
      configurable: true,
      writable: true,
    })
    expect(isPrPreview()).toBe(true)
  })

  it('returns false when hostname does not match', () => {
    Object.defineProperty(window, 'location', {
      value: { ...originalLocation, hostname: 'localhost' },
      configurable: true,
      writable: true,
    })
    expect(isPrPreview()).toBe(false)
  })
})

type FakeRequest = {
  onsuccess: (() => void) | null
  onerror: (() => void) | null
  onblocked: (() => void) | null
  result: { close: () => void }
}

/**
 * Builds a fake IDBFactory whose open() fires the requested handler on a
 * microtask (after the probe assigns onsuccess/onerror), plus a record of the
 * close() and deleteDatabase() calls the probe makes on success. The 'never'
 * outcome leaves the request unsettled so the probe's timeout guard can fire.
 */
const createFakeIdb = (outcome: 'success' | 'error' | 'throw' | 'never' | 'blocked') => {
  const calls = { close: 0, deleteDatabase: 0 }
  const idb = {
    open: (): FakeRequest => {
      if (outcome === 'throw') {
        throw new Error('open() blocked by lockdown mode')
      }
      const request: FakeRequest = {
        onsuccess: null,
        onerror: null,
        onblocked: null,
        result: {
          close: () => {
            calls.close += 1
          },
        },
      }
      if (outcome !== 'never') {
        queueMicrotask(() => {
          if (outcome === 'success') {
            request.onsuccess?.()
          } else if (outcome === 'blocked') {
            request.onblocked?.()
          } else {
            request.onerror?.()
          }
        })
      }
      return request
    },
    deleteDatabase: () => {
      calls.deleteDatabase += 1
    },
  } as unknown as IDBFactory
  return { idb, calls }
}

describe('isIndexedDbAvailable', () => {
  it('resolves true and cleans up the probe db when open() succeeds', async () => {
    const { idb, calls } = createFakeIdb('success')
    expect(await isIndexedDbAvailable(idb)).toBe(true)
    expect(calls.close).toBe(1)
    expect(calls.deleteDatabase).toBe(1)
  })

  it('resolves false when open() errors', async () => {
    const { idb } = createFakeIdb('error')
    expect(await isIndexedDbAvailable(idb)).toBe(false)
  })

  it('resolves false when open() is blocked', async () => {
    const { idb } = createFakeIdb('blocked')
    expect(await isIndexedDbAvailable(idb)).toBe(false)
  })

  it('resolves false when open() throws synchronously', async () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {})
    const { idb } = createFakeIdb('throw')
    expect(await isIndexedDbAvailable(idb)).toBe(false)
    warnSpy.mockRestore()
  })

  it('resolves false when the factory is missing', async () => {
    expect(await isIndexedDbAvailable(null)).toBe(false)
    // The undefined path falls back to globalThis.indexedDB; other test files
    // import 'fake-indexeddb/auto' which installs it globally and never removes
    // it, so pin the global to absent for this assertion.
    const originalIdb = globalThis.indexedDB
    Reflect.deleteProperty(globalThis, 'indexedDB')
    try {
      expect(await isIndexedDbAvailable(undefined)).toBe(false)
    } finally {
      globalThis.indexedDB = originalIdb
    }
  })

  it('resolves false when open() never settles (timeout guard)', async () => {
    const { idb } = createFakeIdb('never')
    const promise = isIndexedDbAvailable(idb)
    await getClock().tickAsync(5000)
    expect(await promise).toBe(false)
  })
})

describe('hasIndexedDbDatabase', () => {
  const idbWith = (...names: string[]) => ({ databases: async () => names.map((name) => ({ name, version: 1 })) })

  it('finds a database by exact name', async () => {
    expect(await hasIndexedDbDatabase('thunderbolt-sync.db', idbWith('thunderbolt-keys', 'thunderbolt-sync.db'))).toBe(
      true,
    )
    expect(await hasIndexedDbDatabase('thunderbolt-sync.db', idbWith('thunderbolt-keys'))).toBe(false)
  })

  it('counts a browser without databases() as having it', async () => {
    expect(await hasIndexedDbDatabase('thunderbolt-sync.db', {} as Pick<IDBFactory, 'databases'>)).toBe(true)
  })
})

describe('deleteIndexedDbDatabase', () => {
  type FakeDeleteRequest = { onsuccess?: () => void; onblocked?: () => void; onerror?: () => void; error?: Error }

  /** A factory whose delete request fires `outcome` once the caller has attached its handlers. */
  const idbThat = (outcome: 'success' | 'blocked' | 'error') => {
    const deleted: string[] = []
    const idb = {
      deleteDatabase: (name: string) => {
        deleted.push(name)
        const request: FakeDeleteRequest = { error: new Error('delete failed') }
        queueMicrotask(() => request[`on${outcome}`]?.())
        return request as unknown as IDBOpenDBRequest
      },
    }
    return { idb, deleted }
  }

  it('resolves once the database is deleted', async () => {
    const { idb, deleted } = idbThat('success')
    await deleteIndexedDbDatabase('thunderbolt-sync.db', idb)
    expect(deleted).toEqual(['thunderbolt-sync.db'])
  })

  it('resolves without waiting when another tab still holds the database open', async () => {
    const { idb } = idbThat('blocked')
    await expect(deleteIndexedDbDatabase('thunderbolt-sync.db', idb)).resolves.toBeUndefined()
  })

  it('rejects when the delete fails', async () => {
    const { idb } = idbThat('error')
    await expect(deleteIndexedDbDatabase('thunderbolt-sync.db', idb)).rejects.toThrow('delete failed')
  })
})

describe('hasOpfsFile', () => {
  const rootThat = (error?: DOMException) => ({
    getFileHandle: async () => {
      if (error) {
        throw error
      }
      return {} as FileSystemFileHandle
    },
  })

  it('finds an existing file', async () => {
    expect(await hasOpfsFile('thunderbolt-sync.db', rootThat())).toBe(true)
  })

  it('reports a missing file', async () => {
    expect(await hasOpfsFile('thunderbolt-sync.db', rootThat(new DOMException('gone', 'NotFoundError')))).toBe(false)
  })

  it('rethrows other errors', async () => {
    await expect(hasOpfsFile('thunderbolt-sync.db', rootThat(new DOMException('no', 'SecurityError')))).rejects.toThrow(
      'no',
    )
  })
})

describe('deleteOpfsFile', () => {
  const rootThat = (error?: DOMException) => {
    const removed: string[] = []
    const root = {
      removeEntry: async (name: string) => {
        if (error) {
          throw error
        }
        removed.push(name)
      },
    }
    return { root, removed }
  }

  it('removes the file', async () => {
    const { root, removed } = rootThat()
    await deleteOpfsFile('thunderbolt-sync-a.db', root)
    expect(removed).toEqual(['thunderbolt-sync-a.db'])
  })

  it('counts a missing file as removed', async () => {
    const { root } = rootThat(new DOMException('gone', 'NotFoundError'))
    await expect(deleteOpfsFile('thunderbolt-sync-a.db', root)).resolves.toBeUndefined()
  })

  it('throws while another tab holds the file open', async () => {
    const { root } = rootThat(new DOMException('in use', 'NoModificationAllowedError'))
    await expect(deleteOpfsFile('thunderbolt-sync-a.db', root)).rejects.toThrow('in use')
  })
})

describe('isTouchPlatform', () => {
  const originalUserAgent = navigator.userAgent
  const originalMaxTouchPoints = navigator.maxTouchPoints

  const stubNavigator = (userAgent: string, maxTouchPoints: number) => {
    Object.defineProperty(navigator, 'userAgent', { value: userAgent, configurable: true })
    Object.defineProperty(navigator, 'maxTouchPoints', { value: maxTouchPoints, configurable: true })
  }

  afterEach(() => {
    Object.defineProperty(navigator, 'userAgent', { value: originalUserAgent, configurable: true })
    Object.defineProperty(navigator, 'maxTouchPoints', { value: originalMaxTouchPoints, configurable: true })
  })

  it('is true for an iPhone browser', () => {
    stubNavigator('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1', 5)
    expect(isTouchPlatform()).toBe(true)
  })

  it('is true for an Android browser', () => {
    stubNavigator('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36', 5)
    expect(isTouchPlatform()).toBe(true)
  })

  it('is true for iPadOS Safari posing as a Mac', () => {
    stubNavigator('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15', 5)
    expect(isTouchPlatform()).toBe(true)
  })

  it('is false for a Mac with no touch input', () => {
    stubNavigator('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15', 0)
    expect(isTouchPlatform()).toBe(false)
  })

  it('is false for a Windows touchscreen laptop', () => {
    stubNavigator('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36', 10)
    expect(isTouchPlatform()).toBe(false)
  })
})

describe('isAndroidPlatform', () => {
  const originalUserAgent = navigator.userAgent

  afterEach(() => {
    Object.defineProperty(navigator, 'userAgent', { value: originalUserAgent, configurable: true })
  })

  it('is false in an Android web browser, which is a web page rather than the app', () => {
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36',
      configurable: true,
    })
    expect(isAndroidPlatform()).toBe(false)
  })
})

describe('parseUserAgent', () => {
  it('reads the OS and browser from a stored user agent', () => {
    expect(
      parseUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0'),
    ).toEqual({ os: 'macos', browser: 'firefox' })
    expect(
      parseUserAgent(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      ),
    ).toEqual({ os: 'windows', browser: 'edge' })
    expect(
      parseUserAgent(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      ),
    ).toEqual({ os: 'ios', browser: 'safari' })
    expect(parseUserAgent('curl/8.7.1')).toEqual({ os: 'unknown', browser: 'unknown' })
    expect(parseUserAgent('Thunderbolt/1 CFNetwork/1490 Darwin/23.0.0').os).toBe('unknown')
  })
})
