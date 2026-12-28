/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { parseNativeMetrics } from './harness-protocol'

const source = readFileSync(new URL('./native-metrics.js', import.meta.url), 'utf8')

const run = (documentElement: { scrollHeight: number }, artifactError?: { reason: string; detail: string }) =>
  new Function('window', 'document', `return (${source})`)(
    { __artifactError: artifactError },
    { documentElement, body: documentElement },
  )

it('is one expression, so the plugin can embed it as `value:(<file>)`', () => {
  expect(() => new Function(`return ({ok:true,value:(${source})})`)).not.toThrow()
})

it('answers with a string the host can parse', () => {
  expect(parseNativeMetrics(run({ scrollHeight: 443 }))).toEqual({ height: 443, error: null })
})

it('reads a page that breaks its own layout as empty instead of throwing', () => {
  expect(parseNativeMetrics(run({ scrollHeight: Number.NaN })).height).toBe(0)
})

it('reports the first runtime error', () => {
  expect(parseNativeMetrics(run({ scrollHeight: 10 }, { reason: 'exception', detail: 'stack' })).error).toEqual({
    reason: 'exception',
    detail: 'stack',
  })
})
