/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { timeline } from '../src/data/timeline'

/** Inspect static output before hydration, including pages served without JavaScript. */
const builtPage = (path: string) => {
  const template = document.createElement('template')
  template.innerHTML = readFileSync(`dist/${path}index.html`, 'utf8')
  return template.content
}

test('the site links to one public roadmap immediately before Blog', () => {
  expect(readdirSync('dist/roadmap')).toEqual(['index.html'])
  for (const path of ['', 'blog/', 'docs/', 'roadmap/']) {
    const page = builtPage(path)
    const menu = page.querySelector('.spark-nav-pages')!
    expect(menu.querySelector('a[href="/roadmap/"] + a[href="/blog/"]')).not.toBeNull()
    if (path === 'blog/' || path === 'roadmap/') {
      expect(page.querySelector('main#main-content.spark-shell h1.spark-editorial-title')).not.toBeNull()
      expect(menu.querySelector('a[aria-current="page"]')?.getAttribute('href')).toBe(`/${path}`)
    }
  }
})

test('the roadmap starts with just the title and all features collapsed', () => {
  const page = builtPage('roadmap/')
  expect(page.querySelector('main h1')?.textContent).toBe('Roadmap')
  expect(page.querySelector('main header p')).toBeNull()
  expect(page.querySelector('main details[open]')).toBeNull()
})

test('visitors can read every feature description in timeline order', () => {
  const page = builtPage('roadmap/')
  expect(page.querySelector('link[rel="canonical"]')?.getAttribute('href')).toBe('https://thunderbolt.io/roadmap/')
  const sections = [...page.querySelectorAll('main section')]
  expect(sections.map((section) => section.querySelector('h2')?.textContent)).toEqual(
    timeline.map(({ label }) => label),
  )
  for (const [i, section] of sections.entries()) {
    const entries = [...section.querySelectorAll('details')]
    const { features } = timeline[i]
    const count = features.length
    expect(section.querySelector('.period span')?.textContent.trim()).toBe(
      `${count} ${count === 1 ? 'feature' : 'features'}`,
    )
    expect(entries.map((entry) => entry.id)).toEqual(features.map(({ id }) => id))
    for (const [j, entry] of entries.entries()) {
      const feature = features[j]
      expect(entry.querySelector('summary')?.textContent.trim()).toBe(feature.title)
      expect(entry.querySelector('p')?.textContent).toBe(feature.description)
    }
  }
})

const sitemap = new DOMParser().parseFromString(readFileSync('dist/sitemap-0.xml', 'utf8'), 'application/xml')
const paths = [...sitemap.querySelectorAll('loc')].map((loc) => new URL(loc.textContent).pathname.slice(1))
const postPaths = paths.filter((path) => path.startsWith('blog/') && path !== 'blog/')

test('the public site uses the homepage frame, navigation, and footer', () => {
  const home = builtPage('')
  const footer = home.querySelector('.spark-page > .spark-footer')!
  expect(footer.querySelector('a[href="/roadmap/"] + a[href="/blog/"]')).not.toBeNull()
  expect(footer.querySelector('a[href="https://blog.thunderbird.net/2020/01/thunderbirds-new-home/"]')).not.toBeNull()
  expect(footer.querySelector('a[href="https://www.mozilla.org/foundation/licensing/website-content/"]')).not.toBeNull()
  expect(paths).toContain('roadmap/')
  expect(paths).toContain('docs/')
  for (const path of paths) {
    const page = builtPage(path)
    expect(page.querySelectorAll('.spark-page .spark-header')).toHaveLength(1)
    expect(page.querySelectorAll('.spark-footer')).toHaveLength(1)
    expect(page.querySelector('.spark-page > .spark-footer')?.innerHTML).toEqual(footer.innerHTML)
    if (path.startsWith('docs/')) {
      expect(page.querySelector('#starlight__sidebar a[href^="/docs/"]')).not.toBeNull()
      expect(page.querySelector('main h1')?.textContent).toBeTruthy()
      expect(page.querySelector('site-search')).not.toBeNull()
      continue
    }
    const main = page.querySelector('main')!
    expect(main.id).toBeTruthy()
    expect(page.querySelector('.spark-skip')?.getAttribute('href')).toBe(`#${main.id}`)
  }
})

test('analytics remain limited to the marketing pages that already used them', () => {
  for (const path of ['', 'privacy/', 'enterprise/', 'download/', 'contact/']) {
    expect(builtPage(path).textContent).toContain('matomo.js')
  }
  for (const path of ['roadmap/', 'blog/', ...postPaths, 'docs/']) {
    expect(builtPage(path).textContent).not.toContain('matomo.js')
  }
})

test('posts retain their article metadata and active blog link', () => {
  expect(postPaths.length).toBeGreaterThan(0)
  for (const path of postPaths) {
    const page = builtPage(path)
    const title = page.querySelector('article h1')!.textContent
    expect(page.querySelector('title')?.textContent).toBe(`${title} · Thunderbolt`)
    expect(page.querySelector('meta[property="og:type"]')?.getAttribute('content')).toBe('article')
    expect(page.querySelector('link[rel="canonical"]')?.getAttribute('href')).toBe(`https://thunderbolt.io/${path}`)
    const cover = page.querySelector('article img.cover')?.getAttribute('src') ?? '/social.png'
    expect(page.querySelector('meta[property="og:image"]')?.getAttribute('content')).toBe(
      new URL(cover, 'https://thunderbolt.io').href,
    )
    expect(page.querySelector('.spark-nav-pages a[aria-current="page"]')?.getAttribute('href')).toBe('/blog/')
  }
})
