/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { appendFileSync, readFileSync } from 'node:fs'

/** An attack spec that marks an expected failure, with every severity annotated in it; "none" stands for a missing one. */
export type Finding = { spec: string; severities: string[]; blocks: boolean }

const severities = ['critical', 'high', 'medium', 'low']

// Dead branches stay in, so a test.fail() behind a NODE_ENV check still counts.
const transpiler = new Bun.Transpiler({ loader: 'ts', deadCodeElimination: false })

const acceptedForm =
  "`test('title', { annotation: { type: 'severity', description: 'low' } }, async () => { test.fail() })`"

// The transpiler keeps an object literal on several lines when the source has it so, hence the \s*.
const severityOf = /type: "severity",\s*description: "([^"]*)"/g

// A mark is rated only by the test whose body opens with it, so a severity left on a fixed test rates nothing.
const ratedFail = /type: "severity",\s*description: "[^"]*"\s*\}\s*\},\s*async \([^)]*\) => \{\s*test\.fail\(/g

/** Read one spec's open finding, or undefined when its code never marks an expected failure. */
export const readFinding = (spec: string, source: string): Finding | undefined => {
  // The transpiler drops comments and prints every string with double quotes.
  const code = transpiler.transformSync(source)
  // shortcut: text search, so any `.fail` counts and only the accepted form is rated; parse the AST if that bites.
  const failCount = code.match(/\.fail\b/g)?.length ?? 0
  if (failCount === 0) {
    return undefined
  }
  // Every severity in the file counts, so a critical on the describe block or on another test still blocks.
  const values = [...code.matchAll(severityOf)].map((match) => match[1])
  const unrated = failCount - (code.match(ratedFail)?.length ?? 0)
  // A severity annotation in a shape this search cannot read (description before type, say) is missing too.
  const unread = (code.match(/"severity"/g)?.length ?? 0) - values.length
  const found = [...values, ...Array.from({ length: Math.max(unrated, unread) }, () => 'none')]
  return { spec, severities: found, blocks: found.some((value) => value === 'critical' || !severities.includes(value)) }
}

/** Render the markdown report; the release is blocked by any blocking finding or by an empty scan. */
export const buildReport = (findings: Finding[], scanned: number) => {
  const rows = findings.map(
    ({ spec, severities, blocks }) => `| ${spec} | ${severities.join(', ')} | ${blocks ? 'yes' : 'no'} |`,
  )
  const blocked = scanned === 0 || findings.some((finding) => finding.blocks)
  const reason =
    scanned === 0
      ? 'The release is blocked because no spec files were found under e2e/e2ee/.'
      : `The release is blocked because a finding is critical or has no valid severity (critical, high, medium or low) for each test.fail(); annotate it as ${acceptedForm}, with test.fail() first in the test body.`
  const markdown = [
    '## Open red-team findings',
    '',
    ...(rows.length > 0 ? ['| Spec | Severity | Blocks |', '| --- | --- | --- |', ...rows] : ['No open findings.']),
    '',
    `Scanned ${scanned} spec files.`,
    ...(blocked ? ['', reason] : []),
  ].join('\n')
  return { blocked, markdown }
}

if (import.meta.main) {
  const specs = Array.from(new Bun.Glob('e2e/e2ee/**/*.spec.ts').scanSync({ dot: true })).sort()
  const findings = specs
    .map((spec) => readFinding(spec, readFileSync(spec, 'utf8')))
    .filter((finding) => finding !== undefined)
  const { blocked, markdown } = buildReport(findings, specs.length)
  console.log(markdown)
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`)
  }
  process.exit(blocked ? 1 : 0)
}
