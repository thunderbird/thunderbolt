/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { copyFileSync, existsSync, mkdirSync, statSync, utimesSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { metricRow } from './report'
import { commandEnv, withScratch } from './system'

const lineExclusions = [
  ':!*.test.ts',
  ':!*.test.tsx',
  ':!*.spec.ts',
  ':!*.spec.tsx',
  ':!backend/drizzle/**',
  ':!bun.lock',
  ':!*.lock',
]
const diffFlags = ['--no-color', '--no-ext-diff', '--no-textconv']

/** Run read-only Git commands without taking an optional lock on the current index. */
export const git = (root: string, args: string[], allowedExitCodes = [0], env = commandEnv) => {
  const result = Bun.spawnSync(['git', '--no-optional-locks', ...args], { cwd: root, env })
  if (result.signalCode || !allowedExitCodes.includes(result.exitCode)) {
    const detail = result.stderr.toString().trim()
    throw new Error(
      `git ${args.join(' ')} failed (${result.signalCode ?? result.exitCode})${detail ? `: ${detail}` : ''}`,
    )
  }
  return result.stdout.toString()
}

/** Resolve the local base and freeze the committed comparison point for this run. */
export const revisionRange = (root: string, requestedBase?: string) => {
  const resolveCommit = (ref: string, optional = false) =>
    git(root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], optional ? [0, 128] : [0]).trim()
  const target =
    requestedBase === undefined
      ? resolveCommit('origin/main', true) || resolveCommit('main')
      : resolveCommit(requestedBase)
  const head = resolveCommit('HEAD')
  const base = git(root, ['merge-base', target, head]).trim()
  const dirty = git(root, ['status', '--porcelain=v1', '--untracked-files=normal']).length > 0
  return { base, head, dirty }
}

/** Sum the numeric columns in Git's numstat output, ignoring binary files. */
export const parseNumstat = (output: string) => {
  const totals = { added: 0, removed: 0 }
  for (const [, added, removed] of output.matchAll(/^(\d+)\t(\d+)\t/gm)) {
    totals.added += Number(added)
    totals.removed += Number(removed)
  }
  return totals
}

/** Find new-side line numbers of additions in a single file's unified patch. */
export const parseAddedLines = (patch: string) => {
  const lines: number[] = []
  let lineNumber = 0
  let remaining = 0
  for (const line of patch.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (hunk) {
      lineNumber = Number(hunk[1])
      remaining = Number(hunk[2] ?? 1)
    } else if (remaining > 0 && (line.startsWith(' ') || line.startsWith('+'))) {
      if (line.startsWith('+')) {
        lines.push(lineNumber)
      }
      lineNumber++
      remaining--
    }
  }
  return lines
}

/** Read names without interpreting Git's printable path escapes. */
const fileNames = (output: string) => output.split('\0').filter(Boolean)

/** Keep both pathspecs for renames so Git can compare the moved file's contents. */
export const parseChangedPaths = (output: string) => {
  const fields = fileNames(output)
  const paths: string[][] = []
  for (let index = 0; index < fields.length; ) {
    const width = fields[index].startsWith('R') ? 3 : 2
    paths.push(fields.slice(index + 1, index + width))
    index += width
  }
  return paths
}

/** Keep the throwaway index from running hooks, fsmonitor or a split index, all of which write outside it. */
const isolatedIndex = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.splitIndex=false', '-c', 'core.fsmonitor=false']

/**
 * Diff the whole working tree, untracked files included, against `base` as if every change were staged.
 * The tree is staged in a throwaway copy of the real index, so files staged with `git add -f` stay in,
 * with its own object directory, so the real index, stash, branches and object store are never written.
 */
export const withWorkingTree = <T>(root: string, use: (diff: (args: string[]) => string) => T): T =>
  withScratch((directory) => {
    const gitPath = (name: string) => resolve(root, git(root, ['rev-parse', '--git-path', name]).trim())
    const index = gitPath('index')
    mkdirSync(join(directory, 'objects'))
    const env = {
      ...commandEnv,
      GIT_INDEX_FILE: join(directory, 'index'),
      GIT_OBJECT_DIRECTORY: join(directory, 'objects'),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: gitPath('objects'),
    }
    if (existsSync(index)) {
      copyFileSync(index, env.GIT_INDEX_FILE)
      // Git re-reads a file whose cached stat matches only when the file is as new as the index. A fresh
      // copy is newer than every file, so it must keep the original's time or a same-size edit made in
      // the second the index was written goes unseen.
      const { atime, mtime } = statSync(index)
      utimesSync(env.GIT_INDEX_FILE, atime, mtime)
    }
    const indexGit = (args: string[]) => git(root, [...isolatedIndex, ...args], [0], env)
    indexGit(['add', '-A', '--', '.'])
    return use((args) => indexGit(['diff', '--cached', ...diffFlags, '--find-renames', ...args]))
  })

/** Apply the same line-count exclusions as the PR Metrics workflow. */
export const lineMetrics = (root: string, base: string) => {
  const totals = withWorkingTree(root, (diff) => parseNumstat(diff(['--numstat', base, '--', ...lineExclusions])))
  return (['added', 'removed'] as const).map((kind) =>
    metricRow(
      {
        id: `lines.${kind}`,
        group: 'lines',
        label: kind === 'added' ? 'Lines added' : 'Lines removed',
        unit: 'lines',
        budget: 'Informational',
      },
      0,
      totals[kind],
      'unchanged',
    ),
  )
}

/** Select source files eligible for Bun coverage. */
const isSource = (path: string) =>
  /\.(?:[cm]?[jt]s|[jt]sx)$/.test(path) && !/\.(?:test|spec|d)\.[cm]?[jt]sx?$/.test(path)

/** Find changed source lines without relying on the quoting of unified patch paths. */
export const changedSourceLines = (root: string, base: string) =>
  withWorkingTree(root, (diff) => {
    const files = parseChangedPaths(diff(['--diff-filter=AMRT', '--name-status', '-z', base, '--']))
    const added = new Map<string, number[]>()
    for (const paths of files) {
      const file = paths.at(-1)
      if (!file?.startsWith('src/') || !isSource(file)) {
        continue
      }
      const lines = parseAddedLines(diff(['--unified=0', base, '--', ...paths.map((path) => `:(literal)${path}`)]))
      if (lines.length > 0) {
        added.set(file, lines)
      }
    }
    return added
  })
