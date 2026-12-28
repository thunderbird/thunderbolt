/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** What a workflow expression reads, by path, such as `github.event_name` or `cancelled()`. */
export type ExpressionContext = { [path: string]: string | number | boolean | null }

/** Parses a workflow file from `.github/workflows/` as the parts the caller reads. */
export const loadWorkflow = <Workflow>(file: string) =>
  Bun.YAML.parse(readFileSync(join(import.meta.dir, '../../.github/workflows', file), 'utf8')) as Workflow

/** Whether `needs.*.result` includes `result`. */
const anyNeedIs = (context: ExpressionContext, result: string) =>
  Object.entries(context).some(([path, value]) => /^needs\.[\w-]+\.result$/.test(path) && value === result)

/**
 * Evaluates a workflow expression, with or without its `${{ }}`, so a test can check what a condition does instead of
 * how it is spelled. Covers the syntax our workflows share with JS (==, !=, !, &&, ||, quotes), `fromJSON`, `always()`,
 * `cancelled()` and `contains(needs.*.result, …)`. As in Actions, a path with no value is an empty string.
 */
export const evaluate = (expression: string, context: ExpressionContext) => {
  const js = expression
    .trim()
    .replace(/^\$\{\{([\s\S]*)\}\}$/, '$1')
    .replace(/\['([\w-]+)'\]/g, '.$1')
    .replace(/contains\(needs\.\*\.result, '(\w+)'\)/g, (_, result) => String(anyNeedIs(context, result)))
    .replace(/\balways\(\)/g, 'true')
    .replace(/\bcancelled\(\)/g, String(context['cancelled()'] ?? false))
    .replace(/\b(?:github|inputs|matrix|needs|steps)(?:\.[\w-]+)+/g, (path) => JSON.stringify(context[path] ?? ''))
  return new Function('fromJSON', `return ${js}`)(JSON.parse)
}

/** Fills in every `${{ }}` of a template, such as a concurrency group. */
export const interpolate = (template: string, context: ExpressionContext) =>
  template.replace(/\$\{\{(.*?)\}\}/g, (_, expression: string) => String(evaluate(expression, context)))

/** Whether a `paths` filter matches `file`: patterns apply in order, `!` excludes, the last match wins. */
export const matchesPaths = (patterns: string[], file: string) =>
  patterns.reduce(
    (included, pattern) =>
      pattern.startsWith('!')
        ? included && !new Bun.Glob(pattern.slice(1)).match(file)
        : included || new Bun.Glob(pattern).match(file),
    false,
  )
