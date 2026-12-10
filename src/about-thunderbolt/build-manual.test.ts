/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { aboutThunderboltManualLength } from './index'
import { aboutThunderboltManual } from './manual'
import { buildAboutThunderboltManual, rewriteFaqLinks } from './build-manual'

const docsRoot = new URL('../../docs/', import.meta.url)

describe('rewriteFaqLinks', () => {
  it.each([
    ['a docs page', './self-hosting/docker-compose.md', 'https://thunderbolt.io/docs/self-hosting/docker-compose'],
    [
      'a docs page with an anchor',
      'self-hosting/configuration.md#organizational-key-escrow',
      'https://thunderbolt.io/docs/self-hosting/configuration#organizational-key-escrow',
    ],
    ['a README, at its folder', './admin/README.md', 'https://thunderbolt.io/docs/admin'],
    ['the docs root README', './README.md', 'https://thunderbolt.io/docs'],
    ['an uppercase extension', './using/Chat.MD', 'https://thunderbolt.io/docs/using/chat'],
    ['a file outside docs', '../TELEMETRY.md', 'https://github.com/thunderbird/thunderbolt/blob/main/TELEMETRY.md'],
    ['a detour through ..', './../TELEMETRY.md', 'https://github.com/thunderbird/thunderbolt/blob/main/TELEMETRY.md'],
    ['a nested ..', './using/../../src/app.tsx', 'https://github.com/thunderbird/thunderbolt/blob/main/src/app.tsx'],
    [
      'an unpublished internals page',
      './internals/architecture/skills.md',
      'https://github.com/thunderbird/thunderbolt/blob/main/docs/internals/architecture/skills.md',
    ],
  ])('resolves %s', (_case, target, expected) => {
    expect(rewriteFaqLinks(`[Link](${target})`)).toBe(`[Link](${expected})`)
  })

  it('leaves absolute URLs and in-page anchors alone', () => {
    const text = '[MPL](https://www.mozilla.org/MPL/2.0/) [Top](#the-product) [Mail](mailto:a@example.com) [Root](/x)'
    expect(rewriteFaqLinks(text)).toBe(text)
  })
})

describe('aboutThunderboltManual', () => {
  it('is the FAQ with every relative link made absolute', async () => {
    const faq = await Bun.file(new URL('faq.md', docsRoot)).text()
    expect(aboutThunderboltManual).toBe(buildAboutThunderboltManual(faq))
    expect(aboutThunderboltManual).toContain('### Is it part of Thunderbird?')
    expect(aboutThunderboltManual).not.toMatch(/\]\((?!https?:|mailto:|#)/)
    expect(aboutThunderboltManual).not.toMatch(/^\s*\[[^\]]+\]:\s*(?!https?:)/m)
  })

  it('links only to docs pages that exist and are published', () => {
    const routes = [...aboutThunderboltManual.matchAll(/\]\(https:\/\/thunderbolt\.io\/docs\/?([^)#\s]*)/g)].map(
      ([, route]) => route!,
    )
    expect(routes.length).toBeGreaterThan(0)
    for (const route of routes) {
      const page = route ? [`${route}.md`, `${route}/README.md`] : ['README.md']
      expect({ route, published: page.some((path) => existsSync(new URL(path, docsRoot))) }).toEqual({
        route,
        published: true,
      })
    }
  })

  it('keeps the composer estimate within 25% of the real length', () => {
    const ratio = aboutThunderboltManualLength / aboutThunderboltManual.length
    // Out of range: set `aboutThunderboltManualLength` in src/about-thunderbolt/index.ts near the real length.
    expect(ratio).toBeGreaterThan(0.75)
    expect(ratio).toBeLessThan(1.25)
  })
})
