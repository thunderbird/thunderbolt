/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, it, mock } from 'bun:test'
import { withSyncedTranscript } from './cloud-chat'

it('does not act on partial history when the SDK resolves its wait after cancellation', async () => {
  const controller = new AbortController()
  const subscription = { waitForFirstSync: async () => controller.abort(), unsubscribe: mock() }
  const run = mock(async () => 'partial export')
  await expect(withSyncedTranscript(subscription, run, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(run).not.toHaveBeenCalled()
  expect(subscription.unsubscribe).toHaveBeenCalledTimes(1)
})

it('holds the stream through asynchronous work and releases it even if the last save fails', async () => {
  const subscription = { waitForFirstSync: async () => {}, unsubscribe: mock() }
  const save = async () => {
    await Promise.resolve()
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
    throw new Error('save failed')
  }
  await expect(withSyncedTranscript(subscription, save, new AbortController().signal)).rejects.toThrow('save failed')
  expect(subscription.unsubscribe).toHaveBeenCalledTimes(1)
})
