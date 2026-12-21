/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { withKeyStoreLock as withLocks, type KeyStoreLock, type KeyStoreLocks } from '@shared/sync/keys/store'

export type { KeyStoreLock }

const keyStoreLockName = 'thunderbolt-account-key-store'

/** The origin-wide Web Lock every tab sharing the key database uses. */
export const webLocks: KeyStoreLocks = {
  supported: () => typeof navigator.locks?.request === 'function',
  request: (run) => navigator.locks.request(keyStoreLockName, run),
}

/** All tabs sharing the key database must support the same exclusive writer lock. */
export const supportsKeyStoreLock = (): boolean => webLocks.supported()

/** Hold the origin-wide key-store lock until the operation and every durable write finish. */
export const withKeyStoreLock = <Result>(operation: (lock: KeyStoreLock) => Promise<Result>): Promise<Result> =>
  withLocks(webLocks, operation)
