/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

export type Browser = 'chrome' | 'firefox' | 'safari'

/**
 * The public half of a key that pins the Chrome extension ID to `jffndijkkgfcfdmpcbfhalbedokkgoec`,
 * so its `chrome-extension://` origin is the same on every machine. Not a secret: Chrome derives
 * the ID from it, and the private half is not needed to load an unpacked extension.
 */
const chromeKey =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA2okQCGBPE46wdxv90O/KSsydnFMjTBIHfkA1iHsOyLexdYJ3/ln5iYnqgSi3GhNDnw6UJokgG80XNncxImUhpjpn3T7E7/G6tsUuzZi7Z41vyHQ/VY0fyo/J/WohqlOsXJ99xicRRUxzSUB3No1QGiF4nxj7jeEOMa79fti1V9YE8YWC73f50ikTO/AKsEFdz6Qc5aYgj5rOp0vwiCgMK2A3MG0VO8oYZEUt7Otnzmpu7HoJk7JlmKUz9QujrweKjy5K+9J5LR919av3GUx5UTU5dQWC6X+xglYFl6L/5iX0MSv4DVxo3haV2AA7eK5jVuC8/VqCez6XJwkkTiTWWwIDAQAB'

/** Firefox's add-on ID. Unlike Chrome's, it does not set the origin: each install gets a random `moz-extension://` UUID. */
export const geckoId = 'quick-ask@thunderbolt.io'

const icon = 'icons/icon-32.png'

/**
 * Builds the manifest for one browser. They share everything except how the chat is shown
 * (Chrome's `side_panel`, Firefox's `sidebar_action`, Safari's toolbar popover), how the
 * background script runs, and how the extension is identified.
 */
export const createManifest = (browser: Browser) => {
  const shared = {
    manifest_version: 3,
    name: 'Thunderbolt Quick Ask',
    description: 'Ask Thunderbolt a question from any page.',
    version: '0.0.1',
    icons: { '32': icon, '180': 'icons/icon-180.png' },
    action: { default_title: 'Ask Thunderbolt', default_icon: { '32': icon } },
    host_permissions: ['http://localhost/*'],
    commands: {
      _execute_action: {
        suggested_key: { default: 'Alt+Shift+T' },
        description: 'Open Thunderbolt Quick Ask',
      },
    },
  }

  if (browser === 'firefox') {
    return {
      ...shared,
      // Firefox files new toolbar buttons under the Extensions menu. This one has to be in view:
      // clicking it is what grants `activeTab`, while Firefox's own sidebar button only toggles the
      // sidebar. Applies at install, so an existing install keeps wherever the user put it.
      action: { ...shared.action, default_area: 'navbar' },
      browser_specific_settings: { gecko: { id: geckoId, strict_min_version: '128.0' } },
      sidebar_action: { default_panel: 'sidepanel.html', default_title: 'Thunderbolt', default_icon: icon },
      background: { scripts: ['background.js'], type: 'module' },
      permissions: ['storage', 'activeTab', 'scripting'],
    }
  }

  if (browser === 'safari') {
    // Safari has no side panel or sidebar, so the chat opens as the toolbar button's popover.
    // Opening it is a click on the button, which grants `activeTab`, so no background script is
    // needed to open anything. The popover closes when the page is clicked.
    return {
      ...shared,
      action: { ...shared.action, default_popup: 'sidepanel.html' },
      permissions: ['storage', 'activeTab', 'scripting'],
    }
  }

  return {
    ...shared,
    key: chromeKey,
    side_panel: { default_path: 'sidepanel.html' },
    background: { service_worker: 'background.js', type: 'module' },
    permissions: ['sidePanel', 'storage', 'activeTab', 'scripting'],
  }
}
