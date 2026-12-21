/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, relative, sep } from 'node:path'
import { thunderboltHomeDir } from './paths.ts'

/** Whether `dir` is safe to remove: absolute, and neither the user's home directory nor one of its ancestors. */
const isRemovableHome = (dir: string, home: string): boolean => {
  if (!isAbsolute(dir)) return false
  const fromDirToHome = relative(dir, home)
  const homeIsInsideDir = fromDirToHome === '' || !(fromDirToHome === '..' || fromDirToHome.startsWith(`..${sep}`) || isAbsolute(fromDirToHome))
  return !homeIsInsideDir
}

/**
 * Deletes the Thunderbolt home directory and returns the line to show. A `THUNDERBOLT_HOME` that is
 * relative, empty, the user's home directory or one of its ancestors is refused and nothing is removed.
 */
export const deleteThunderboltHome = async (
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): Promise<string> => {
  const dir = thunderboltHomeDir(env, home)
  if (!isRemovableHome(dir, home)) {
    return `Logged out, but local data was kept: THUNDERBOLT_HOME ("${dir}") must be an absolute path to a directory only Thunderbolt uses.`
  }
  await rm(dir, { recursive: true, force: true })
  return `Logged out and deleted all Thunderbolt data from this computer (${dir}).`
}
