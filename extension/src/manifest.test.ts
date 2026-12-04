/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { createManifest, geckoId } from './manifest'

describe('createManifest', () => {
  it('gives Chrome a side panel, a service worker and the pinned key', () => {
    const manifest = createManifest('chrome')
    expect(manifest).toMatchObject({
      side_panel: { default_path: 'sidepanel.html' },
      background: { service_worker: 'background.js' },
    })
    expect(manifest).toHaveProperty('key')
    expect(manifest.permissions).toContain('sidePanel')
    expect(manifest).not.toHaveProperty('sidebar_action')
  })

  it('gives Firefox a sidebar, background scripts and a gecko id, without Chrome-only keys', () => {
    const manifest = createManifest('firefox')
    expect(manifest).toMatchObject({
      sidebar_action: { default_panel: 'sidepanel.html' },
      background: { scripts: ['background.js'] },
      browser_specific_settings: { gecko: { id: geckoId } },
    })
    expect(manifest).not.toHaveProperty('key')
    expect(manifest).not.toHaveProperty('side_panel')
    expect(manifest.permissions).not.toContain('sidePanel')
  })

  it('asks both browsers for the same page-reading permissions', () => {
    for (const browser of ['chrome', 'firefox'] as const) {
      expect(createManifest(browser).permissions).toEqual(expect.arrayContaining(['activeTab', 'scripting', 'storage']))
    }
  })
})
