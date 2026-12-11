/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { invoke } from '@tauri-apps/api/core'
import { getPlatform } from './platform'

type ShowAndroidKeyboardDeps = {
  getPlatform: typeof getPlatform
  invoke: (cmd: string) => Promise<unknown>
}

const defaultDeps: ShowAndroidKeyboardDeps = { getPlatform, invoke }

/**
 * Raises the Android soft keyboard for the field that just took focus. Android
 * WebView raises it for a programmatic focus only after the page has had a user
 * gesture, which a page cold-started from the home-screen widget never has. A
 * no-op on every other platform.
 */
export const showAndroidKeyboard = async (deps: ShowAndroidKeyboardDeps = defaultDeps): Promise<void> => {
  if (deps.getPlatform() !== 'android') {
    return
  }
  await deps.invoke('plugin:platform-utils|show_keyboard')
}
