/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import {
  closeTab,
  enterAddress,
  openBackgroundTab,
  openTab,
  selectTab,
  updateTab,
  type PreviewTabs,
} from './preview-tabs'

const threeTabs: PreviewTabs = {
  tabs: [
    { id: 'a', url: 'https://a.example/' },
    { id: 'b', url: 'https://b.example/' },
    { id: 'c', url: 'https://c.example/' },
  ],
  activeTabId: 'b',
}

describe('openTab', () => {
  test('starts the tab list', () => {
    expect(openTab(null, 'https://a.example/', 'a')).toEqual({
      tabs: [{ id: 'a', url: 'https://a.example/' }],
      activeTabId: 'a',
    })
  })

  test('adds an active tab at the end', () => {
    const next = openTab(threeTabs, 'https://d.example/', 'd')
    expect(next.tabs.map((tab) => tab.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(next.activeTabId).toBe('d')
  })

  test('switches to a tab already showing the URL', () => {
    expect(openTab(threeTabs, 'https://c.example/', 'd')).toEqual({ ...threeTabs, activeTabId: 'c' })
  })

  test('always opens a new empty tab', () => {
    const once = openTab(threeTabs, '', 'd')
    expect(openTab(once, '', 'e').tabs).toHaveLength(5)
  })
})

describe('openBackgroundTab', () => {
  test('inserts the tab after its opener and stays on the active tab', () => {
    const next = openBackgroundTab(threeTabs, { url: 'https://d.example/', openerId: 'a', openerSession: 7 }, 'd')
    expect(next.tabs.map((tab) => tab.id)).toEqual(['a', 'd', 'b', 'c'])
    expect(next.activeTabId).toBe('b')
    expect(next.tabs[1]).toEqual({ id: 'd', url: 'https://d.example/', openerSession: 7 })
  })

  test('opens another tab even when one already shows the url', () => {
    const next = openBackgroundTab(threeTabs, { url: 'https://c.example/', openerId: 'c' }, 'd')
    expect(next.tabs.map((tab) => tab.id)).toEqual(['a', 'b', 'c', 'd'])
  })

  test.each([
    'file:///etc/passwd',
    'about:config',
    'chrome://browser/content/',
    'javascript:alert(1)',
    'data:text/html,x',
  ])('ignores a page asking to open %s', (url) => {
    expect(openBackgroundTab(threeTabs, { url, openerId: 'a' }, 'd')).toBe(threeTabs)
  })
})

describe('closeTab', () => {
  test('activates the tab that takes its place', () => {
    expect(closeTab(threeTabs, 'b')).toEqual({ tabs: [threeTabs.tabs[0], threeTabs.tabs[2]], activeTabId: 'c' })
  })

  test('activates the previous tab when closing the last one in the strip', () => {
    expect(closeTab({ ...threeTabs, activeTabId: 'c' }, 'c')?.activeTabId).toBe('b')
  })

  test('keeps the active tab when closing another', () => {
    expect(closeTab(threeTabs, 'a')?.activeTabId).toBe('b')
  })

  test('returns null once no tab is left', () => {
    expect(closeTab({ tabs: [threeTabs.tabs[0]], activeTabId: 'a' }, 'a')).toBeNull()
  })
})

describe('selectTab and updateTab', () => {
  test('select ignores an unknown tab', () => {
    expect(selectTab(threeTabs, 'a').activeTabId).toBe('a')
    expect(selectTab(threeTabs, 'z')).toBe(threeTabs)
  })

  test('update changes only that tab', () => {
    const next = updateTab(threeTabs, 'a', { title: 'A', url: 'https://a.example/next' })
    expect(next.tabs[0]).toEqual({ id: 'a', url: 'https://a.example/next', title: 'A' })
    expect(next.tabs.slice(1)).toEqual(threeTabs.tabs.slice(1))
  })
})

describe('enterAddress', () => {
  test('counts each address the user enters, even the page already shown', () => {
    const titled = updateTab(threeTabs, 'a', { title: 'A' })
    const once = enterAddress(titled, 'a', 'https://a.example/')
    expect(once.tabs[0]).toEqual({ id: 'a', url: 'https://a.example/', title: undefined, loadRequest: 1 })
    expect(enterAddress(once, 'a', 'https://a.example/').tabs[0].loadRequest).toBe(2)
    expect(once.tabs.slice(1)).toEqual(threeTabs.tabs.slice(1))
  })
})
