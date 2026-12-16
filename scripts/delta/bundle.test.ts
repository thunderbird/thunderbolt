/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { buildBaseBundle, bundleMetrics, measureBundle, normalizeChunkName } from './bundle'
import { createRepo } from './repo-fixture'
import { commandEnv } from './system'

test('chunk names lose only the Vite hash', () => {
  expect(normalizeChunkName('settings-layout-B3_k-Pxs.js')).toBe('settings-layout')
  expect(normalizeChunkName('entry-1234567-.js')).toBe('entry')
  expect(normalizeChunkName('special-worker.js')).toBe('special-worker')
  // JS emitted as a raw asset carries a second, twelve-character hash (webkitCompatAssetFileNames).
  expect(normalizeChunkName('pdf.worker-AbCd1234-0123456789ab.mjs')).toBe('pdf.worker')
})

test('bundle rows use inclusive growth and shrink thresholds and include added and removed chunks', () => {
  const metrics = bundleMetrics(
    { entry: 100, total: 300, chunks: { entry: 100, gone: 190, small: 10 } },
    { entry: 110, total: 351, chunks: { entry: 110, new: 230, small: 11 } },
    { entryGrowthBytes: 10, totalGrowthBytes: 50, chunkGrowthBytes: 20, shrinkToleranceBytes: 5 },
  )
  expect(metrics.map(({ id, delta, verdict }) => [id, delta, verdict])).toEqual([
    ['bundle.entry', 10, 'unchanged'],
    ['bundle.total', 51, 'regressed'],
    ['bundle.chunk:entry', 10, 'unchanged'],
    ['bundle.chunk:gone', -190, 'improved'],
    ['bundle.chunk:new', 230, 'regressed'],
    ['bundle.chunk:small', 1, 'unchanged'],
  ])
})

test('bundle gzip matches per-file level 9 compression and never sums chunks that share a name', () => {
  const dist = mkdtempSync(join(tmpdir(), 'delta-fixture-'))
  try {
    const assets = join(dist, 'assets')
    mkdirSync(assets)
    const entry = 'console.log("entry")'
    const chunk = 'console.log("chunk")'
    writeFileSync(join(assets, 'entry-ABCDEFGH.js'), entry)
    writeFileSync(join(assets, 'app-12345678.js'), chunk)
    writeFileSync(join(assets, 'app-87654321.js'), chunk)
    writeFileSync(join(assets, 'app-87654321.js.map'), 'ignored')
    writeFileSync(join(assets, '.hidden.js'), 'ignored')
    mkdirSync(join(assets, 'directory.js'))
    const entryBytes = gzipSync(entry, { level: 9 }).length
    const chunkBytes = gzipSync(chunk, { level: 9 }).length
    expect(measureBundle(dist)).toEqual({
      entry: entryBytes,
      total: entryBytes + chunkBytes * 2,
      chunks: { entry: entryBytes },
      duplicates: { app: [chunkBytes, chunkBytes] },
    })
  } finally {
    rmSync(dist, { recursive: true, force: true })
  }
})

test('entry measurement follows the size-limit glob in supplied distributions', () => {
  const dist = mkdtempSync(join(tmpdir(), 'delta-fixture-'))
  try {
    const assets = join(dist, 'assets')
    mkdirSync(assets)
    writeFileSync(join(assets, 'entry-fixture.js'), 'console.log(123)')
    expect(measureBundle(dist).entry).toBeGreaterThan(0)
  } finally {
    rmSync(dist, { recursive: true, force: true })
  }
})

const limits = { entryGrowthBytes: 10, totalGrowthBytes: 50, chunkGrowthBytes: 20, shrinkToleranceBytes: 5 }

test('chunks sharing a name cannot cancel each other out', () => {
  const metrics = bundleMetrics(
    { entry: 100, total: 220, chunks: { entry: 100 }, duplicates: { route: [20, 100] } },
    { entry: 100, total: 220, chunks: { entry: 100 }, duplicates: { route: [40, 80] } },
    limits,
  )
  expect(metrics.find(({ id }) => id === 'bundle.chunk:route')).toMatchObject({ verdict: 'not_measured', delta: null })
  expect(metrics.find(({ id }) => id === 'bundle.chunk:route')?.note).toContain('route')
  const same = bundleMetrics(
    { entry: 1, total: 120, chunks: { entry: 1 }, duplicates: { route: [20, 100] } },
    { entry: 1, total: 120, chunks: { entry: 1 }, duplicates: { route: [20, 100] } },
    limits,
  )
  expect(same.some(({ id }) => id.includes('route'))).toBe(false)
})

test('total covers every JS file in the build output while entry keeps its glob', () => {
  const dist = mkdtempSync(join(tmpdir(), 'delta-fixture-'))
  try {
    mkdirSync(join(dist, 'assets'))
    mkdirSync(join(dist, '@powersync/worker'), { recursive: true })
    mkdirSync(join(dist, '.vite'))
    writeFileSync(join(dist, 'assets', 'entry-ABCDEFGH.js'), 'console.log("entry")')
    writeFileSync(join(dist, '@powersync/worker', 'sync.js'), 'console.log("worker worker worker")')
    writeFileSync(join(dist, '.vite', 'hidden.js'), 'ignored')
    writeFileSync(join(dist, 'index.html'), '<html></html>')
    const bundle = measureBundle(dist)
    const worker = gzipSync('console.log("worker worker worker")', { level: 9 }).length
    expect(bundle.total).toBe(bundle.entry + worker)
    expect(bundle.chunks['@powersync/worker/sync']).toBe(worker)
  } finally {
    rmSync(dist, { recursive: true, force: true })
  }
})

test('chunks sharing a name regress when even the closest pairing by size grows past the budget', () => {
  const route = (duplicates: Record<string, number[]>, chunks: Record<string, number> = {}) => ({
    entry: 1,
    total: 1,
    chunks: { entry: 1, ...chunks },
    duplicates,
  })
  const verdict = (before: ReturnType<typeof route>, after: ReturnType<typeof route>) =>
    bundleMetrics(before, after, limits).find(({ id }) => id === 'bundle.chunk:route')
  expect(verdict(route({ route: [21, 21] }), route({}, { route: 20480 }))).toMatchObject({ verdict: 'regressed' })
  expect(verdict(route({ route: [20, 100] }), route({ route: [30, 150] }))).toMatchObject({
    verdict: 'regressed',
    delta: 50,
  })
  expect(verdict(route({ route: [20, 100] }), route({ route: [100, 41] }))).toMatchObject({ verdict: 'regressed' })
  expect(verdict(route({ route: [20, 100] }), route({ route: [40, 120] }))).toMatchObject({
    verdict: 'not_measured',
  })
})

test('symlinks in the build output are skipped, never followed', () => {
  const dist = mkdtempSync(join(tmpdir(), 'delta-fixture-'))
  const outside = mkdtempSync(join(tmpdir(), 'delta-outside-'))
  try {
    const assets = join(dist, 'assets')
    mkdirSync(assets)
    writeFileSync(join(assets, 'entry-ABCDEFGH.js'), 'console.log("entry")')
    writeFileSync(join(outside, 'leak.js'), 'console.log("outside")')
    symlinkSync(dist, join(assets, 'loop'))
    symlinkSync(outside, join(assets, 'x.js'))
    symlinkSync(outside, join(assets, 'outside'))
    symlinkSync(join(assets, 'missing.js'), join(assets, 'broken-12345678.js'))
    symlinkSync(join(assets, 'entry-ABCDEFGH.js'), join(assets, 'alias-12345678.js'))
    const entry = gzipSync('console.log("entry")', { level: 9 }).length
    expect(measureBundle(dist)).toEqual({ entry, total: entry, chunks: { entry }, duplicates: {} })
  } finally {
    rmSync(dist, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

const worktrees = (repo: ReturnType<typeof createRepo>) => repo.git('worktree', 'list', '--porcelain')

/** A base build step that records where it ran and the pids of itself and a grandchild, then runs `then`. */
const recordingStep = (marker: string, then: string) => ({
  command: [
    process.execPath,
    '-e',
    `const child = Bun.spawn(['sleep', '30']);
require('node:fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ cwd: process.cwd(), pids: [process.pid, child.pid] }));
${then}`,
  ],
  env: commandEnv,
})

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const until = async (done: () => boolean) => {
  for (let attempt = 0; attempt < 50 && !done(); attempt++) {
    await Bun.sleep(100)
  }
}

test('a failed base build removes only its own worktree and scratch directory', async () => {
  const repo = createRepo({ 'README.md': 'x' })
  const workdir = mkdtempSync(join(tmpdir(), 'delta-failure-'))
  const marker = join(workdir, 'marker')
  try {
    const before = worktrees(repo)
    await expect(
      buildBaseBundle(repo.dir, repo.base, [recordingStep(marker, 'child.kill(); process.exit(3)')]),
    ).rejects.toThrow('failed (3)')
    const { cwd } = JSON.parse(readFileSync(marker, 'utf8'))
    expect(existsSync(cwd)).toBe(false)
    expect(existsSync(join(cwd, '..'))).toBe(false)
    expect(worktrees(repo)).toBe(before)
  } finally {
    repo.cleanup()
    rmSync(workdir, { recursive: true, force: true })
  }
})

test('an interrupted base build stops its process group and removes only its own worktree', async () => {
  const repo = createRepo({ 'README.md': 'x' })
  const workdir = mkdtempSync(join(tmpdir(), 'delta-interrupt-'))
  const marker = join(workdir, 'marker')
  const unrelated = join(workdir, 'unrelated')
  const script = join(workdir, 'build.ts')
  repo.git('worktree', 'add', '-q', '--detach', unrelated, repo.base)
  renameSync(unrelated, `${unrelated}-moved`)
  const before = worktrees(repo)
  writeFileSync(
    script,
    `import { buildBaseBundle } from ${JSON.stringify(join(import.meta.dir, 'bundle'))}
const step = ${JSON.stringify(recordingStep(marker, 'await Bun.sleep(30_000)'))}
await buildBaseBundle(${JSON.stringify(repo.dir)}, ${JSON.stringify(repo.base)}, [{ ...step, env: process.env }])
`,
  )
  const child = Bun.spawn([process.execPath, script], { stdio: ['ignore', 'ignore', 'ignore'] })
  try {
    await until(() => existsSync(marker))
    const { cwd, pids }: { cwd: string; pids: number[] } = JSON.parse(readFileSync(marker, 'utf8'))
    expect(worktrees(repo)).toContain(cwd)
    child.kill('SIGTERM')
    expect(await child.exited).toBe(143)
    await until(() => !pids.some(isAlive))
    expect(pids.filter(isAlive)).toEqual([])
    expect(existsSync(cwd)).toBe(false)
    expect(existsSync(join(cwd, '..'))).toBe(false)
    expect(worktrees(repo)).toBe(before)
  } finally {
    child.kill('SIGKILL')
    repo.cleanup()
    rmSync(workdir, { recursive: true, force: true })
  }
})
