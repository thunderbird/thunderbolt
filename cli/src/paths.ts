/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Shared filesystem locations for persistent thunderbolt CLI state. */

import { homedir } from 'node:os'
import { join } from 'node:path'

/** Root for all thunderbolt CLI state. `THUNDERBOLT_HOME` overrides the default
 *  `~/.thunderbolt`, enabling isolated identities for testing/multi-account. */
export const thunderboltHomeDir = (
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string => env.THUNDERBOLT_HOME ?? join(home, '.thunderbolt')

/** Resolves persisted CLI config path. */
export const configPath = (env: Readonly<Record<string, string | undefined>> = process.env): string =>
  join(thunderboltHomeDir(env), 'config.json')

/** Resolves persisted CLI account installation path. */
export const authConfigPath = (env: Readonly<Record<string, string | undefined>> = process.env): string =>
  join(thunderboltHomeDir(env), 'auth.json')

/** Resolves the encryption key file path. */
export const keyStorePath = (env: Readonly<Record<string, string | undefined>> = process.env): string =>
  join(thunderboltHomeDir(env), 'e2ee-keys.json')

/** Resolves the file that records whether sync is on and which account owns the local copy. */
export const syncStatePath = (env: Readonly<Record<string, string | undefined>> = process.env): string =>
  join(thunderboltHomeDir(env), 'sync.json')

/** Directory holding the local PowerSync database. */
export const databaseDir = (home: string = thunderboltHomeDir()): string => join(home, 'db')

/** The PID lock file that keeps one CLI process syncing per database. */
export const syncLockPath = (home: string = thunderboltHomeDir()): string => join(databaseDir(home), 'sync.lock')

/** Directory the bundled native libraries are extracted into, one subfolder per content hash. */
export const nativeLibDir = (home: string = thunderboltHomeDir()): string => join(home, 'lib')
