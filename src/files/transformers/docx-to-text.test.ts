/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import { createRequire } from 'node:module'

// Resolved from mammoth, as the bundle resolves it: the app's own xmldom is another copy.
const requireFromMammoth = createRequire(import.meta.resolve('mammoth'))

describe('the XML parser mammoth reads a document with', () => {
  test('is 0.8.15 or later, which reads attributes in one pass (GHSA-8344-3jmq-59r6)', () => {
    expect(Bun.semver.satisfies(requireFromMammoth('@xmldom/xmldom/package.json').version, '>=0.8.15')).toBe(true)
  })

  test('reads an element with 25,000 different attributes in one pass, so a document cannot freeze the chat', () => {
    // Before 0.8.15 it compared each attribute with every earlier one, about 1.3 s of CPU here, and slower under load.
    const { DOMParser } = requireFromMammoth('@xmldom/xmldom')
    const attributes = Array.from({ length: 25_000 }, (_, index) => `a${index}=""`).join(' ')

    const started = performance.now()
    const element = new DOMParser().parseFromString(`<p ${attributes}/>`, 'text/xml').documentElement

    expect(element.attributes.length).toBe(25_000)
    expect(performance.now() - started).toBeLessThan(1_500)
  })
})
