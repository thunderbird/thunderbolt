/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

export type Group = 'lines' | 'bundle' | 'coverage' | 'licenses'
export type Verdict = 'regressed' | 'improved' | 'unchanged' | 'not_measured'

export type Metric = {
  id: string
  group: Group
  label: string
  unit: string
  base: number | null
  head: number | null
  delta: number | null
  budget: string
  verdict: Verdict
  note: string
}

export type MetricDefinition = Pick<Metric, 'id' | 'group' | 'label' | 'unit' | 'budget'>

export type Report = {
  base: string
  head: string
  dirty: boolean
  metrics: Metric[]
  verdict: Verdict
}

/** Use entry/total/changed-lines measurements independently to decide the report verdict. */
export const overallVerdict = (verdicts: Verdict[]): Verdict =>
  (['regressed', 'improved', 'unchanged'] as const).find((verdict) => verdicts.includes(verdict)) ?? 'not_measured'

/** The delta is meaningful only for rows with two comparable measurements. */
export const metricRow = (
  { id, group, label, unit, budget }: MetricDefinition,
  base: number | null,
  head: number | null,
  verdict: Verdict,
  note = '',
): Metric => ({
  id,
  group,
  label,
  unit,
  base,
  head,
  delta: base === null || head === null ? null : head - base,
  budget,
  verdict,
  note,
})

/** Render a stable table that stays readable when output is redirected. */
export const formatReport = (report: Report) => {
  const columns = ['Metric', 'Base', 'Head', 'Delta', 'Unit', 'Verdict', 'Budget', 'Note']
  const rows = report.metrics.map(({ label, base, head, delta, unit, verdict, budget, note }) => [
    label,
    String(base ?? '—'),
    String(head ?? '—'),
    delta !== null && delta > 0 ? `+${delta}` : String(delta ?? '—'),
    unit,
    verdict,
    budget,
    note,
  ])
  const widths = columns.map((column, index) => Math.max(column.length, ...rows.map((row) => row[index].length)))
  const formatRow = (row: string[]) =>
    row
      .map((cell, index) => cell.padEnd(widths[index]))
      .join('  ')
      .trimEnd()
  return [
    `Base ${report.base} · Head ${report.head}${report.dirty ? ' (dirty)' : ''}`,
    formatRow(columns),
    formatRow(widths.map((width) => '-'.repeat(width))),
    ...rows.map(formatRow),
    `Overall: ${report.verdict}`,
  ].join('\n')
}
