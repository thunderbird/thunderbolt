/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getAK, listDEKs } from '@/crypto'

/**
 * Returns true when the sync setup wizard is needed before enabling sync: the
 * v2 key hierarchy is incomplete — an AK plus at least one wrapped DEK must
 * exist locally.
 */
export const needsSyncSetupWizard = async (): Promise<boolean> => {
  const [ak, wrappedDEKs] = await Promise.all([getAK(), listDEKs()])
  return !ak || wrappedDEKs.length === 0
}

/**
 * Whether this device holds the Account Key, which is all it needs to open the sync stream.
 *
 * Deliberately weaker than {@link needsSyncSetupWizard}: a device with an AK but no wrapped DEK
 * can restore the DEKs through the codec's key request once the stream is open, so it can sync,
 * while the wizard rule asks whether the keys are already complete locally. The connect, the
 * connector's credentials gate and the switches that show sync on or off all use this rule, so
 * they cannot disagree about whether the device is syncing.
 */
export const hasAccountKey = async (): Promise<boolean> => !!(await getAK())

/**
 * Re-exported from `@shared/e2ee-types`, which owns the map so the backend can
 * enforce the same contract on upload. This module remains the frontend's
 * import site: it is the encode-selection authority for the upload encoder.
 * Decode stays prefix-gated (any `__enc:` value), so a stale client still
 * decodes columns it does not know are encrypted.
 */
export { encryptedColumnsMap } from '@shared/e2ee-types'
