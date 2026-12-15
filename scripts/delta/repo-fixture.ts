/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }

/** Create a real temporary git repository holding `files` as its only commit; a null value deletes a file. */
export const createRepo = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), 'delta-repo-'))
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(
      ['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
      { cwd: dir, env: gitEnv, stdout: 'pipe', stderr: 'pipe' },
    )
    if (!result.success) {
      throw new Error(`git ${args.join(' ')}: ${result.stderr.toString()}`)
    }
    return result.stdout.toString().trim()
  }
  const write = (changes: Record<string, string | null>) => {
    for (const [file, content] of Object.entries(changes)) {
      if (content === null) {
        rmSync(join(dir, file), { force: true })
        continue
      }
      mkdirSync(dirname(join(dir, file)), { recursive: true })
      writeFileSync(join(dir, file), content)
    }
  }
  git('init', '-q', '-b', 'main')
  write({ '.gitignore': 'node_modules\n', ...files })
  git('add', '-A')
  git('commit', '-qm', 'base')
  return {
    dir,
    git,
    write,
    base: git('rev-parse', 'HEAD'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}
