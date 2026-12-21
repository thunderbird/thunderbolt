/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Hidden smoke hook (`thunderbolt db check`): proves a built binary can open its database and load the extension. */

import { thunderboltHomeDir } from '../paths.ts'
import { openLocalDatabase } from './open.ts'

/** Opens the database under the thunderbolt home and returns the loaded library versions and the database path. */
export const runDbCheck = async (): Promise<string> => {
  const { powerSync, path, close } = await openLocalDatabase({ home: thunderboltHomeDir() })
  try {
    const versions = await powerSync.get<{ powersync: string; sqlite: string }>(
      'SELECT powersync_rs_version() AS powersync, sqlite_version() AS sqlite',
    )
    return `powersync ${versions.powersync}\nsqlite ${versions.sqlite}\ndb ${path}`
  } finally {
    await close()
  }
}
