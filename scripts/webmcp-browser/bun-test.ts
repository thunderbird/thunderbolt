/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * `bun:test`, for a browser page.
 *
 * `webmcp-browser-check.ts` maps the `bun:test` import to this file when it
 * bundles the WebMCP contract suite, so the suite runs unchanged in Chrome.
 * Only what the suite uses is here. A missing export fails the bundle, which
 * is the signal to add it.
 *
 * `expect` and `spyOn` come from Vitest's browser-safe packages, at the
 * version the repo's `vitest` already pins. Jest's standalone `expect` would
 * be the closer match, but it requires Node built-ins and cannot be bundled
 * for a browser. Both share `bun:test`'s Jest-style API for every matcher the
 * suite calls.
 */

import { chai, JestAsymmetricMatchers, JestChaiExpect, JestExtend } from '@vitest/expect'
import type { expect as bunExpect } from 'bun:test'

chai.use(JestExtend)
chai.use(JestChaiExpect)
chai.use(JestAsymmetricMatchers)

/** Typed as `bun:test`'s, which is what the suite is written against. */
export const expect = chai.expect as unknown as typeof bunExpect
export { spyOn } from '@vitest/spy'

/** One registered test, named with its `describe` path. */
export type TestCase = { name: string; run: () => unknown }

const cases: TestCase[] = []
const path: string[] = []

/** Groups tests under a name. Runs the body now, as `bun:test` does. */
export const describe = (name: string, body: () => void): void => {
  path.push(name)
  try {
    body()
  } finally {
    path.pop()
  }
}

/** `%p` and `%s` in a test name, filled the way `bun:test` fills them for the values the suite passes. */
const formatName = (name: string, args: readonly unknown[]): string => {
  const values = [...args]
  return name.replace(/%[ps]/g, (token) => {
    const value = values.shift()
    return token === '%p' ? JSON.stringify(value) : String(value)
  })
}

const register = (name: string, run: () => unknown): void => {
  cases.push({ name: [...path, name].join(' › '), run })
}

/** Registers a test. `it.each(rows)(name, fn)` registers one per row. */
export const it = Object.assign(register, {
  each:
    <Row>(rows: readonly Row[]) =>
    (name: string, run: (...args: Row extends readonly unknown[] ? Row : [Row]) => unknown) => {
      for (const row of rows) {
        const args = (Array.isArray(row) ? row : [row]) as Row extends readonly unknown[] ? Row : [Row]
        register(formatName(name, args), () => run(...args))
      }
    },
})

/** Hands over every test registered so far and forgets them. */
export const takeTestCases = (): TestCase[] => cases.splice(0)
