/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { compareBundles, type BundleBudget } from './bundle'
import { measureCoverage } from './coverage'
import { lineMetrics, revisionRange } from './git'
import { measureLicenses, type LicenseBudget } from './licenses'
import { formatReport, overallVerdict, type Group, type Metric, type Report } from './report'

type Budgets = { bundle: BundleBudget; coverage: { changedLinesMinimumPercent: number }; licenses: LicenseBudget }

const groups = ['lines', 'bundle', 'coverage', 'licenses'] as const satisfies readonly Group[]

const usage =
  'Usage: bun run delta [--base <ref>] [--only <ids>] [--json] [--build] [--head-dist <dir>] [--base-dist <dir>] [--lcov <file>] [--no-tests] [--help]'

/** Parse CLI options and keep metric order independent of the requested group order. */
export const parseOptions = (args: string[]) => {
  const { values } = parseArgs({
    args,
    options: {
      base: { type: 'string' },
      only: { type: 'string' },
      json: { type: 'boolean', default: false },
      build: { type: 'boolean', default: false },
      'head-dist': { type: 'string' },
      'base-dist': { type: 'string' },
      lcov: { type: 'string' },
      'no-tests': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  })
  const selected = values.only?.split(',') ?? groups
  const invalid = selected.find((name) => !groups.some((group) => group === name))
  if (invalid !== undefined) {
    throw new Error(`Unknown metric group "${invalid}". Use ${groups.join(',')}.`)
  }
  for (const option of ['base', 'head-dist', 'base-dist', 'lcov'] as const) {
    if (values[option] === '') {
      throw new Error(`--${option} needs a value.`)
    }
  }
  return {
    groups: groups.filter((group) => selected.includes(group)),
    base: values.base,
    json: values.json,
    build: values.build,
    headDist: values['head-dist'],
    baseDist: values['base-dist'],
    lcov: values.lcov,
    noTests: values['no-tests'],
    help: values.help,
  }
}

/** Fail on invalid budgets rather than accidentally approving a result with a missing threshold. */
const readBudgets = (): Budgets => {
  const budgets: Partial<Budgets> | null = JSON.parse(readFileSync(join(import.meta.dir, 'budgets.json'), 'utf8'))
  const bundle = budgets?.bundle
  const coverage = budgets?.coverage
  const licenses = budgets?.licenses
  const minimum = coverage?.changedLinesMinimumPercent
  if (
    !bundle ||
    ![bundle.entryGrowthBytes, bundle.totalGrowthBytes, bundle.chunkGrowthBytes, bundle.shrinkToleranceBytes].every(
      (number) => Number.isSafeInteger(number) && number >= 0,
    ) ||
    !coverage ||
    minimum === undefined ||
    !Number.isFinite(minimum) ||
    minimum < 0 ||
    minimum > 100 ||
    !licenses ||
    ![licenses.allowed, licenses.denied, licenses.lockfiles].every(
      (list) => Array.isArray(list) && list.every((id) => id?.trim().length > 0),
    )
  ) {
    throw new Error('Invalid scripts/delta/budgets.json')
  }
  return { bundle, coverage, licenses }
}

/** Measure the selected groups once and print one report. */
const main = async (args: string[]) => {
  const options = parseOptions(args)
  if (options.help) {
    console.log(usage)
    return 0
  }
  const root = resolve(import.meta.dir, '../..')
  const revisions = revisionRange(root, options.base)
  const budgets = readBudgets()
  const measure = {
    lines: () => lineMetrics(root, revisions.base),
    bundle: () => compareBundles(root, revisions.base, budgets.bundle, options),
    coverage: async () => [
      await measureCoverage(
        root,
        revisions.base,
        budgets.coverage.changedLinesMinimumPercent,
        options.lcov,
        options.noTests,
      ),
    ],
    licenses: async () => [await measureLicenses(root, revisions.base, budgets.licenses)],
  } satisfies Record<Group, () => Metric[] | Promise<Metric[]>>
  const metrics: Metric[] = []
  for (const group of options.groups) {
    metrics.push(...(await measure[group]()))
  }
  const verdict = overallVerdict(metrics.map((metric) => metric.verdict))
  const report: Report = { ...revisions, metrics, verdict }
  console.log(options.json ? JSON.stringify(report) : formatReport(report))
  return verdict === 'regressed' ? 1 : 0
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (error) {
    console.error(`delta: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
  }
}
