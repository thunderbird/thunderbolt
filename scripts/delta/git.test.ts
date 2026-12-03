/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test } from 'bun:test'
import { mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { changedSourceLines, git, lineMetrics, parseAddedLines, parseChangedPaths, parseNumstat } from './git'
import { createRepo } from './repo-fixture'

test('numstat sums text changes and skips binary entries', () => {
  expect(parseNumstat('3\t1\tsrc/with spaces.ts\n-\t-\ticon.png\n0\t4\tsrc/old.ts\n')).toEqual({
    added: 3,
    removed: 5,
  })
})

test('added lines use head line numbers across replacement, insertion and deletion hunks', () => {
  const patch = [
    '--- a/src/file.ts',
    '+++ b/src/file.ts',
    '@@ -1,3 +1,4 @@',
    ' context',
    '-removed',
    '+replacement',
    '+another',
    ' context',
    '@@ -8 +9,0 @@',
    '-deleted',
    '@@ -12,0 +13 @@',
    '++++someOperator',
    '\\ No newline at end of file',
  ].join('\n')
  expect(parseAddedLines(patch)).toEqual([2, 3, 13])
})

test('changed paths keep both sides of renames and preserve unusual path characters', () => {
  expect(parseChangedPaths(['M', 'src/with space.ts', 'R075', 'old.ts', 'src/with\ttab.ts', ''].join('\0'))).toEqual([
    ['src/with space.ts'],
    ['old.ts', 'src/with\ttab.ts'],
  ])
})

const body = Array.from({ length: 12 }, (_, index) => `export const value${index} = ${index}`).join('\n') + '\n'
const counts = (root: string, base: string) => lineMetrics(root, base).map(({ head }) => head)

test('an untracked move of a tracked file adds and removes nothing', async () => {
  const repo = createRepo({ 'src/a.ts': body })
  try {
    repo.write({ 'src/a.ts': null, 'src/b.ts': body })
    expect(counts(repo.dir, repo.base)).toEqual([0, 0])
    expect(changedSourceLines(repo.dir, repo.base).size).toBe(0)
  } finally {
    repo.cleanup()
  }
})

test('a same-size edit made in the second the index was written is still seen', () => {
  const repo = createRepo({ 'src/a.ts': 'export const a = 1\n' })
  try {
    // Git trusts a file's cached stat unless the file is as new as the index itself. Reproduce that
    // window without waiting: same size, same mtime as the index entry, index stamped with that time.
    const stamp = new Date(1_700_000_000_000)
    const file = join(repo.dir, 'src/a.ts')
    repo.git('config', 'core.trustctime', 'false')
    utimesSync(file, stamp, stamp)
    repo.git('add', '-A')
    repo.write({ 'src/a.ts': 'export const a = 2\n' })
    utimesSync(file, stamp, stamp)
    utimesSync(join(repo.dir, '.git/index'), stamp, stamp)
    expect(counts(repo.dir, repo.base)).toEqual([1, 1])
  } finally {
    repo.cleanup()
  }
})

test('an untracked move with an edit counts only the edited lines', () => {
  const repo = createRepo({ 'src/a.ts': body })
  try {
    repo.write({ 'src/a.ts': null, 'src/b.ts': `${body}export const extra = 1\n` })
    expect(counts(repo.dir, repo.base)).toEqual([1, 0])
    expect([...changedSourceLines(repo.dir, repo.base)]).toEqual([['src/b.ts', [13]]])
  } finally {
    repo.cleanup()
  }
})

test('a staged deletion restored as identical untracked content is no change', () => {
  const repo = createRepo({ 'src/a.ts': body })
  try {
    repo.git('rm', '--cached', '-q', 'src/a.ts')
    expect(counts(repo.dir, repo.base)).toEqual([0, 0])
    expect(changedSourceLines(repo.dir, repo.base).size).toBe(0)
  } finally {
    repo.cleanup()
  }
})

test('measuring the working tree leaves the index, objects and status untouched', () => {
  const repo = createRepo({ 'src/a.ts': body })
  try {
    repo.write({ 'src/new.ts': 'export const fresh = 1\n', 'src/a.ts': `${body}// edit\n` })
    const snapshot = () => [
      readFileSync(join(repo.dir, '.git/index')).toString('hex'),
      repo.git('status', '--porcelain'),
      repo.git('count-objects', '-v'),
      git(repo.dir, ['stash', 'list']),
    ]
    const before = snapshot()
    expect(counts(repo.dir, repo.base)).toEqual([2, 0])
    changedSourceLines(repo.dir, repo.base)
    expect(snapshot()).toEqual(before)
  } finally {
    repo.cleanup()
  }
})

test('a file staged with git add -f stays in the comparison although it is ignored', () => {
  const repo = createRepo({ 'src/a.ts': body })
  try {
    repo.write({ 'node_modules/forced.ts': 'export const forced = 1\n' })
    repo.git('add', '-f', 'node_modules/forced.ts')
    expect(counts(repo.dir, repo.base)).toEqual([1, 0])
  } finally {
    repo.cleanup()
  }
})

test('the temporary index runs no hooks and writes no split index into the repository', () => {
  const repo = createRepo({ 'src/a.ts': body, 'tracked.txt': 'same\n' })
  try {
    repo.git('config', 'core.splitIndex', 'true')
    repo.git('update-index', '--split-index')
    repo.write({ 'src/a.ts': `${body}// edit\n` })
    const hooks = join(repo.dir, '.git', 'hooks')
    mkdirSync(hooks, { recursive: true })
    writeFileSync(join(hooks, 'post-index-change'), '#!/bin/sh\necho hook >> tracked.txt\n', { mode: 0o755 })
    const sharedIndexes = () => readdirSync(join(repo.dir, '.git')).filter((name) => name.startsWith('sharedindex.'))
    const before = sharedIndexes()
    expect(counts(repo.dir, repo.base)).toEqual([1, 0])
    expect(changedSourceLines(repo.dir, repo.base).get('src/a.ts')).toEqual([13])
    expect(sharedIndexes()).toEqual(before)
    expect(readFileSync(join(repo.dir, 'tracked.txt'), 'utf8')).toBe('same\n')
  } finally {
    repo.cleanup()
  }
})
