/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, mock } from 'bun:test'
import { showAndroidKeyboard } from './show-android-keyboard'

describe('showAndroidKeyboard', () => {
  it('asks the native plugin for the keyboard on Android', async () => {
    const invoke = mock(async () => undefined)
    await showAndroidKeyboard({ getPlatform: () => 'android', invoke })
    expect(invoke).toHaveBeenCalledWith('plugin:platform-utils|show_keyboard')
  })

  it.each(['web', 'ios', 'macos'] as const)('does nothing on %s', async (platform) => {
    const invoke = mock(async () => undefined)
    await showAndroidKeyboard({ getPlatform: () => platform, invoke })
    expect(invoke).not.toHaveBeenCalled()
  })
})
