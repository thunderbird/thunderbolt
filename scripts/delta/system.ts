/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Prevent interactive Git or package-manager prompts when running from an agent or CI. */
export const commandEnv = { ...process.env, CI: 'true', GIT_TERMINAL_PROMPT: '0', HUSKY: '0' }

/** Keep all subprocess output off stdout, which can be reserved for the JSON report. */
export const runTask = (cwd: string, command: string[], env = commandEnv, timeout?: number) => {
  const result = Bun.spawnSync(command, { cwd, env, timeout, stdin: 'ignore', stdout: 2, stderr: 'inherit' })
  if (!result.success) {
    throw new Error(`${command.join(' ')} failed (${result.signalCode ?? result.exitCode})`)
  }
}

/** Remove generated build and coverage artifacts after success or failure. */
export const withScratch = <T>(use: (directory: string) => T): T => {
  const directory = mkdtempSync(join(tmpdir(), 'thunderbolt-delta-'))
  try {
    return use(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
