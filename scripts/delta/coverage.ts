/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { Node } from 'typescript'
import { changedSourceLines } from './git'
import { metricRow, type MetricDefinition } from './report'
import { commandEnv, runTask, withScratch } from './system'

type Coverage = Map<string, Map<number, boolean>>
/** `lines` is keyed by repo-relative path; `foreign` lists LCOV paths with line data outside this checkout. */
type LcovReport = { lines: Coverage; foreign: string[] }

/**
 * Resolve an LCOV path to a repo-relative key, or undefined when it lies outside this checkout. Relative
 * paths are resolved against `src/`, the directory this script's Bun run writes them from.
 */
const sourcePath = (root: string, path: string) => {
  if (/^[A-Za-z]:|\\/.test(path)) {
    return undefined
  }
  const key = relative(root, resolve(root, 'src', path))
  return key === '..' || key.startsWith('../') || isAbsolute(key) ? undefined : key
}

/** Read executable-line data and merge hits across repeated LCOV records for the same file. */
export const parseLcov = (text: string, root: string): LcovReport => {
  const inside: Coverage = new Map()
  const outside: Coverage = new Map()
  let hits: Map<number, boolean> | undefined
  for (const record of text.split(/\r?\n/)) {
    if (record.startsWith('SF:')) {
      const path = record.slice(3)
      const key = sourcePath(root, path)
      const coverage = key === undefined ? outside : inside
      hits = coverage.get(key ?? path) ?? new Map()
      coverage.set(key ?? path, hits)
    } else if (record === 'end_of_record') {
      hits = undefined
    } else if (record.startsWith('DA:')) {
      const [, line, count] = /^DA:(\d+),(\d+)(?:,.*)?$/.exec(record) ?? []
      if (!hits || !line || !count || Number(line) < 1) {
        throw new Error(`Invalid LCOV line record: ${record}`)
      }
      hits.set(Number(line), Number(count) > 0 || hits.get(Number(line)) === true)
    }
  }
  // Branch-only records carry no line data, so they say nothing about the file's executable lines.
  const withLines = (coverage: Coverage) => new Map([...coverage].filter(([, lines]) => lines.size > 0))
  return { lines: withLines(inside), foreign: [...withLines(outside).keys()] }
}

/** Estimate executable source lines only where Bun never loaded the module and emitted no line map. */
export const executableLines = async (file: string, text: string) => {
  // Loaded on demand: the script must run without installed dependencies when no metric needs them.
  const { default: ts } = await import('typescript')
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest)
  const lines = new Set<number>()
  const visit = (node: Node) => {
    if (
      node.kind === ts.SyntaxKind.EndOfFileToken ||
      ts.isEmptyStatement(node) ||
      ts.isTypeNode(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      (ts.isJsxText(node) && node.containsOnlyTriviaWhiteSpaces) ||
      (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) ||
      (ts.isExportDeclaration(node) && node.isTypeOnly) ||
      ((ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) && node.isTypeOnly) ||
      (ts.canHaveModifiers(node) &&
        ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword))
    ) {
      return
    }

    // A block's opening brace alone does not run code.
    if (!ts.isSourceFile(node) && !ts.isBlock(node)) {
      lines.add(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return lines
}

/** Build the coverage row with an absolute minimum, since there is no base percentage. */
const coverageDefinition = (minimum: number): MetricDefinition => ({
  id: 'coverage.changed-lines',
  group: 'coverage',
  label: 'Changed executable lines covered',
  unit: '%',
  budget: `Minimum ${minimum}%`,
})

/** Measure only executable additions, with zero hits for changed files absent from Bun's report. */
export const coverageMetric = async (
  changedLines: Map<string, number[]>,
  { lines, foreign }: LcovReport,
  readSource: (file: string) => string,
  minimum: number,
) => {
  const definition = coverageDefinition(minimum)
  if (changedLines.size > 0 && foreign.length > 0) {
    const sample = foreign.slice(0, 3).join(', ')
    const more = foreign.length > 3 ? ` and ${foreign.length - 3} more` : ''
    return metricRow(definition, null, null, 'not_measured', `LCOV is not from this checkout: ${sample}${more}.`)
  }
  const totals = { covered: 0, executable: 0 }
  const missing: string[] = []
  for (const file of [...changedLines.keys()].sort()) {
    const changed = changedLines.get(file) ?? []
    const hits = lines.get(file)
    if (hits) {
      for (const line of changed) {
        if (!hits.has(line)) {
          continue
        }
        totals.executable++
        if (hits.get(line)) {
          totals.covered++
        }
      }
      continue
    }
    const estimated = await executableLines(file, readSource(file))
    const uncovered = changed.filter((line) => estimated.has(line)).length
    if (uncovered > 0) {
      totals.executable += uncovered
      missing.push(`${file} (${uncovered})`)
    }
  }
  if (totals.executable === 0) {
    return metricRow(definition, null, null, 'unchanged', 'No changed executable lines.')
  }
  const percent = (100 * totals.covered) / totals.executable
  const summary = `${totals.covered}/${totals.executable} changed executable lines covered.`
  const note =
    missing.length > 0 ? `${summary} Absent from LCOV and counted as uncovered: ${missing.join(', ')}.` : summary
  return metricRow(definition, null, percent, percent < minimum ? 'regressed' : 'unchanged', note)
}

/** Use the supplied LCOV or run the same frontend suite that the advisory CI comment uses. */
export const measureCoverage = (root: string, base: string, minimum: number, lcov?: string, noTests?: boolean) => {
  if (!lcov && noTests) {
    return metricRow(coverageDefinition(minimum), null, null, 'not_measured', 'Supply --lcov or omit --no-tests.')
  }
  const files = changedSourceLines(root, base)
  const measure = (text: string) => {
    const report = parseLcov(text, root)
    // A path that resolves to no file here, such as a repo-relative one from a run at the root, is not ours.
    const absent = [...report.lines.keys()].filter((file) => !existsSync(join(root, file)))
    return coverageMetric(
      files,
      { ...report, foreign: [...report.foreign, ...absent] },
      (file) => readFileSync(join(root, file), 'utf8'),
      minimum,
    )
  }
  if (lcov) {
    return measure(readFileSync(lcov, 'utf8'))
  }
  if (files.size === 0) {
    return measure('')
  }
  const text = withScratch((directory) => {
    // Coverage instrumentation can push large archive tests past the usual 5s timeout.
    runTask(
      root,
      [
        process.execPath,
        'test',
        '--cwd=src',
        '--timeout=3600000',
        '--coverage',
        '--coverage-reporter=lcov',
        `--coverage-dir=${directory}`,
      ],
      commandEnv,
      20 * 60 * 1000,
    )
    return readFileSync(join(directory, 'lcov.info'), 'utf8')
  })
  return measure(text)
}
