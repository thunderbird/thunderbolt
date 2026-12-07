/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Subprocess } from 'bun'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { metricRow, type MetricDefinition, type Verdict } from './report'
import { commandEnv, runTask, withScratch } from './system'

export type BundleBudget = {
  entryGrowthBytes: number
  totalGrowthBytes: number
  chunkGrowthBytes: number
  shrinkToleranceBytes: number
}

/**
 * `chunks` maps each hash-stripped name carried by exactly one file to its gzip size. Names carried by
 * several files go to `duplicates` as sorted sizes, because Vite gives distinct lazy modules the same
 * name and they cannot be told apart: vite.config.ts does not emit a build manifest to say which is which.
 */
type Bundle = { entry: number; total: number; chunks: Record<string, number>; duplicates?: Record<string, number[]> }

const viteHash = /-[\w-]{8}(?:-[0-9a-f]{12})?\.[cm]?js$/
const productionEnv = { ...commandEnv, NODE_ENV: 'production' }

/**
 * Vite uses an eight-character URL-safe hash in entry and lazy JS filenames. JS emitted as a raw asset
 * (workers) carries a second, twelve-character hash from `webkitCompatAssetFileNames`.
 */
export const normalizeChunkName = (fileName: string) => fileName.replace(viteHash, '').replace(/\.[cm]?js$/, '')

/**
 * Every JS file the build ships, as paths relative to the output directory. Dot-entries are skipped, and
 * so are symlinks: following them can loop, leave the output, or abort on a broken link.
 */
const jsFiles = (dist: string, directory = ''): string[] =>
  readdirSync(join(dist, directory), { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith('.') && !entry.isSymbolicLink())
    .flatMap((entry) => {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        return jsFiles(dist, path)
      }
      return entry.isFile() && /\.[cm]?js$/.test(entry.name) ? [path] : []
    })
    .sort()

/** Match size-limit's level-9 gzip per file and sum the bytes users would download. */
export const measureBundle = (dist: string): Bundle => {
  const sizesByName = new Map<string, number[]>()
  const sizes = { entry: 0, total: 0 }
  for (const file of jsFiles(dist)) {
    const size = gzipSync(readFileSync(join(dist, file)), { level: 9 }).length
    const name = normalizeChunkName(file.replace(/^assets\//, ''))
    sizesByName.set(
      name,
      [...(sizesByName.get(name) ?? []), size].sort((left, right) => left - right),
    )
    sizes.total += size
    if (file.startsWith('assets/entry-')) {
      sizes.entry += size
    }
  }
  if (sizes.entry === 0) {
    throw new Error(`No entry-*.js in ${join(dist, 'assets')}`)
  }
  const unique = [...sizesByName].filter(([, list]) => list.length === 1).map(([name, [size]]) => [name, size])
  const duplicates = [...sizesByName].filter(([, list]) => list.length > 1)
  return { ...sizes, chunks: Object.fromEntries(unique), duplicates: Object.fromEntries(duplicates) }
}

/** Express the same threshold for the entry, total, and changed chunk rows. */
const bundleDefinition = (id: string, label: string, growth: number, tolerance: number): MetricDefinition => ({
  id: `bundle.${id}`,
  group: 'bundle',
  label,
  unit: 'bytes',
  budget: `Growth ≤ ${growth} B, improvement below −${tolerance} B`,
})

/** Small reductions can come from minification or changed hash strings in chunk imports. */
const bundleVerdict = (change: number, growth: number, tolerance: number): Verdict => {
  if (change > growth) {
    return 'regressed'
  }
  return change < -tolerance ? 'improved' : 'unchanged'
}

/**
 * Pair same-named chunks by sorted size, an unmatched chunk pairing with 0 (added or removed), and return
 * the pair that grows most. No other pairing has a smaller largest growth, so that growth is a lower bound.
 */
const largestGrowthPair = (before: number[], after: number[]) => {
  const width = Math.max(before.length, after.length)
  const padded = (sizes: number[]) => [...Array(width - sizes.length).fill(0), ...sizes].sort((a, b) => a - b)
  const [low, high] = [padded(before), padded(after)]
  return low
    .map((size, index) => [size, high[index]])
    .reduce((worst, pair) => (pair[1] - pair[0] > worst[1] - worst[0] ? pair : worst))
}

/** Report changed, added and removed chunks, including entry changes in the chunk list. */
export const bundleMetrics = (base: Bundle | null, head: Bundle | null, budget: BundleBudget) => {
  const { entryGrowthBytes, totalGrowthBytes, chunkGrowthBytes, shrinkToleranceBytes } = budget
  const row = (id: string, label: string, before: number | null, after: number | null, growth: number) => {
    const definition = bundleDefinition(id, label, growth, shrinkToleranceBytes)
    if (before === null || after === null) {
      return metricRow(definition, null, null, 'not_measured', 'Pass --build or both --head-dist and --base-dist.')
    }
    return metricRow(definition, before, after, bundleVerdict(after - before, growth, shrinkToleranceBytes))
  }
  const totals = [
    row('entry', 'JS entry chunk (gzip)', base?.entry ?? null, head?.entry ?? null, entryGrowthBytes),
    row('total', 'Total JS (gzip)', base?.total ?? null, head?.total ?? null, totalGrowthBytes),
  ]
  if (!base || !head) {
    return totals
  }
  const sizesOf = ({ chunks, duplicates }: Bundle, name: string) => {
    if (duplicates && Object.hasOwn(duplicates, name)) {
      return duplicates[name]
    }
    return Object.hasOwn(chunks, name) ? [chunks[name]] : []
  }
  const names = new Set(
    [base, head].flatMap(({ chunks, duplicates }) => [...Object.keys(chunks), ...Object.keys(duplicates ?? {})]),
  )
  const chunks = [...names].sort().flatMap((name) => {
    const before = sizesOf(base, name)
    const after = sizesOf(head, name)
    if (before.join() === after.join()) {
      return []
    }
    const id = `chunk:${name}`
    const label = `JS chunk ${name} (gzip)`
    if (before.length <= 1 && after.length <= 1) {
      return [row(id, label, before[0] ?? 0, after[0] ?? 0, chunkGrowthBytes)]
    }
    const definition = bundleDefinition(id, label, chunkGrowthBytes, shrinkToleranceBytes)
    const shared = `${before.length} base and ${after.length} head chunks are named ${name} and cannot be told apart`
    const [low, high] = largestGrowthPair(before, after)
    return high - low > chunkGrowthBytes
      ? [
          metricRow(
            definition,
            low,
            high,
            'regressed',
            `${shared}; this is the smallest worst growth any pairing allows.`,
          ),
        ]
      : [metricRow(definition, null, null, 'not_measured', `${shared}; their total is in the total row.`)]
  })
  return [...totals, ...chunks]
}

const baseBuildSteps = [
  { command: [process.execPath, 'install', '--frozen-lockfile'], env: commandEnv },
  { command: [process.execPath, 'run', 'build'], env: productionEnv },
]

/**
 * Build the merge-base in a detached worktree and measure it. Each step runs in its own process group, so
 * on SIGINT or SIGTERM the group is killed and this run's worktree and scratch directory are removed
 * before exiting; the same cleanup runs after success or failure.
 */
export const buildBaseBundle = async (root: string, base: string, steps = baseBuildSteps): Promise<Bundle> => {
  const scratch = mkdtempSync(join(tmpdir(), 'thunderbolt-delta-'))
  const worktree = join(scratch, 'base')
  const step: { child?: Subprocess } = {}
  const cleanup = () => {
    // Until Bun reaps the step, its group exists even if its leader has exited.
    if (step.child && step.child.exitCode === null && step.child.signalCode === null) {
      process.kill(-step.child.pid, 'SIGKILL')
    }
    Bun.spawnSync(['git', 'worktree', 'remove', '--force', worktree], {
      cwd: root,
      env: commandEnv,
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    rmSync(scratch, { recursive: true, force: true })
  }
  const interrupt = (signal: NodeJS.Signals) => {
    cleanup()
    process.exit(128 + constants.signals[signal])
  }
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', interrupt)
  try {
    runTask(root, ['git', 'worktree', 'add', '--detach', worktree, base])
    for (const { command, env } of steps) {
      const child = (step.child = Bun.spawn(command, {
        cwd: worktree,
        env,
        detached: true,
        stdin: 'ignore',
        stdout: 2,
        stderr: 'inherit',
      }))
      const code = await child.exited
      if (code !== 0) {
        throw new Error(`${command.join(' ')} failed (${child.signalCode ?? code})`)
      }
    }
    return measureBundle(join(worktree, 'dist'))
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
    cleanup()
  }
}

/** Prefer prebuilt snapshots and build only the sides the caller did not supply. */
export const compareBundles = async (
  root: string,
  base: string,
  budget: BundleBudget,
  options: { build: boolean; headDist?: string; baseDist?: string },
) => {
  if (!options.build && !options.headDist && !options.baseDist) {
    return bundleMetrics(null, null, budget)
  }
  if (!options.build && (!options.headDist || !options.baseDist)) {
    throw new Error('Pass both --head-dist and --base-dist, or add --build to build the missing side.')
  }
  const before = options.baseDist ? measureBundle(options.baseDist) : await buildBaseBundle(root, base)
  const after = options.headDist
    ? measureBundle(options.headDist)
    : withScratch((dist) => {
        runTask(root, [process.execPath, 'run', 'build', '--outDir', dist], productionEnv)
        return measureBundle(dist)
      })
  return bundleMetrics(before, after, budget)
}
