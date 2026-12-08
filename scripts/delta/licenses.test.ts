/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { lockPackages, platformReason } from './license-data'
import { licenseMetric, measureLicenses, packageManifestPath } from './licenses'
import { createRepo } from './repo-fixture'

test('Bun lock parsing deduplicates physical placements by resolved name and version', () => {
  const packages = lockPackages(`{
    // Bun writes JSONC, with trailing commas.
    "packages": {
      "dep": ["dep@1.0.0", "", {}, "integrity"],
      "alias": ["dep@1.0.0", "", {}, "integrity"],
      "@scope/parent/@scope/dep": ["@scope/dep@2.0.0", "", {}],
    },
  }`)
  expect(packages).toEqual(
    new Map([
      ['dep@1.0.0', ['alias', 'dep']],
      ['@scope/dep@2.0.0', ['@scope/parent/@scope/dep']],
    ]),
  )
  expect(packageManifestPath('/workspace', '@scope/parent/@scope/dep')).toBe(
    join('/workspace', 'node_modules', '@scope/parent', 'node_modules', '@scope/dep', 'package.json'),
  )
})

test('licence rules reject missing, denied and novel metadata and accept known and explicitly allowed metadata', () => {
  const metric = licenseMetric(
    [
      {
        workspace: 'cli',
        known: new Set(['MIT', 'GPL-3.0-only']),
        added: [
          { id: 'known@1.0.0', license: 'MIT' },
          { id: 'denied@1.0.0', license: 'GPL-3.0-only' },
          { id: 'allowed@1.0.0', license: 'BSD-2-Clause' },
          { id: 'new@1.0.0', license: 'Apache-2.0' },
          { id: 'missing@1.0.0', license: null },
        ],
      },
    ],
    { allowed: ['BSD-2-Clause', 'GPL-3.0-only'], denied: ['GPL-3.0-only'], lockfiles: [] },
  )
  expect(metric).toMatchObject({ verdict: 'regressed', head: 5 })
  expect(metric.note).toContain('cli/denied@1.0.0 (GPL-3.0-only, denied)')
  expect(metric.note).toContain('cli/new@1.0.0 (Apache-2.0, new licence)')
  expect(metric.note).toContain('cli/missing@1.0.0 (no readable licence)')
  expect(metric.note).not.toContain('known@')
  expect(metric.note).not.toContain('allowed@')
})

const manifest = (name: string, license: string, version = '1.0.0') => JSON.stringify({ name, version, license })
const lock = (packages: Record<string, unknown[]>) => JSON.stringify({ packages })
const budget = { allowed: [], denied: ['GPL-3.0-only'], lockfiles: ['bun.lock', 'backend/bun.lock', 'cli/bun.lock'] }
const otherOs = process.platform === 'darwin' ? 'linux' : 'darwin'

test('a changed lock without node_modules does not hide a regression in another workspace', async () => {
  const repo = createRepo({ 'bun.lock': lock({}), 'backend/bun.lock': lock({}) })
  try {
    repo.write({
      'bun.lock': lock({ gpl: ['gpl@1.0.0', '', {}] }),
      'node_modules/gpl/package.json': manifest('gpl', 'GPL-3.0-only'),
      'backend/bun.lock': lock({ other: ['other@1.0.0', '', {}] }),
    })
    const metric = await measureLicenses(repo.dir, repo.base, budget)
    expect(metric.verdict).toBe('regressed')
    expect(metric.note).toContain('./gpl@1.0.0 (GPL-3.0-only, denied)')
    expect(metric.note).toContain('backend')
  } finally {
    repo.cleanup()
  }
})

test('a changed lock without node_modules alone is not measured, naming the workspace', async () => {
  const repo = createRepo({ 'backend/bun.lock': lock({}) })
  try {
    repo.write({ 'backend/bun.lock': lock({ other: ['other@1.0.0', '', {}] }) })
    expect(await measureLicenses(repo.dir, repo.base, budget)).toMatchObject({ verdict: 'not_measured' })
  } finally {
    repo.cleanup()
  }
})

test('workspace packages are read from the repository, with or without a version', async () => {
  const repo = createRepo({ 'bun.lock': lock({ known: ['known@1.0.0', '', {}] }) })
  try {
    repo.write({
      'bun.lock': lock({
        known: ['known@1.0.0', '', {}],
        '@fixture/local': ['@fixture/local@workspace:packages/local', '', {}],
      }),
      'node_modules/known/package.json': manifest('known', 'MIT'),
      'packages/local/package.json': JSON.stringify({ name: '@fixture/local', license: 'MIT' }),
    })
    expect(await measureLicenses(repo.dir, repo.base, budget)).toMatchObject({ verdict: 'unchanged', head: 1 })
  } finally {
    repo.cleanup()
  }
})

test('a git, tarball, file or link package is never measured: its installed copy is not tied to the lock', async () => {
  const resolutions = ['github:someone/dep#abc123', 'https://example.com/dep.tgz', 'file:../dep', 'link:dep']
  for (const resolution of resolutions) {
    const repo = createRepo({ 'bun.lock': lock({ known: ['known@1.0.0', '', {}] }) })
    try {
      const write = (license: string) =>
        repo.write({
          'bun.lock': lock({ known: ['known@1.0.0', '', {}], dep: [`dep@${resolution}`, '', {}] }),
          'node_modules/known/package.json': manifest('known', 'MIT'),
          'node_modules/dep/package.json': manifest('dep', license, '2.3.4'),
        })
      write('MIT')
      const metric = await measureLicenses(repo.dir, repo.base, budget)
      expect(metric.verdict).toBe('not_measured')
      expect(metric.note).toContain(`dep@${resolution}`)
      expect(metric.note).toContain('locked revision')
      // A stale copy can show a denied licence the locked revision no longer has: no evidence either way.
      write('GPL-3.0-only')
      expect(await measureLicenses(repo.dir, repo.base, budget)).toMatchObject({ verdict: 'not_measured' })
    } finally {
      repo.cleanup()
    }
  }
})

test('a version bump whose licence nothing else uses is unproven, while a denied or missing one still regresses', async () => {
  const repo = createRepo({ 'bun.lock': lock({ known: ['known@1.0.0', '', {}], font: ['font@1.0.0', '', {}] }) })
  try {
    const write = (license: string | undefined) =>
      repo.write({
        'bun.lock': lock({ known: ['known@1.0.0', '', {}], font: ['font@2.0.0', '', {}] }),
        'node_modules/known/package.json': manifest('known', 'MIT'),
        'node_modules/font/package.json': JSON.stringify({ name: 'font', version: '2.0.0', license }),
      })
    write('OFL-1.1')
    const kept = await measureLicenses(repo.dir, repo.base, budget)
    expect(kept.verdict).toBe('not_measured')
    expect(kept.note).toContain('font@2.0.0 (OFL-1.1 may be unchanged')
    write('MIT')
    expect(await measureLicenses(repo.dir, repo.base, budget)).toMatchObject({ verdict: 'unchanged' })
    write('GPL-3.0-only')
    expect(await measureLicenses(repo.dir, repo.base, budget)).toMatchObject({ verdict: 'regressed' })
    write(undefined)
    expect(await measureLicenses(repo.dir, repo.base, budget)).toMatchObject({ verdict: 'regressed' })
  } finally {
    repo.cleanup()
  }
})

test('an unreadable retained package leaves a new licence unproven but not a denied or missing one', async () => {
  const retained: Record<string, unknown[]> = {
    known: ['known@1.0.0', '', {}],
    gone: ['gone@1.0.0', '', {}],
    'other-os': ['other-os@1.0.0', '', { os: otherOs }],
  }
  const repo = createRepo({ 'bun.lock': lock(retained) })
  try {
    repo.write({
      'node_modules/known/package.json': manifest('known', 'MIT'),
      'node_modules/apache/package.json': manifest('apache', 'Apache-2.0'),
      'node_modules/gpl/package.json': manifest('gpl', 'GPL-3.0-only'),
      'node_modules/bare/package.json': JSON.stringify({ name: 'bare', version: '1.0.0' }),
    })
    const measure = (added: Record<string, unknown[]>, base = retained) => {
      repo.write({ 'bun.lock': lock({ ...base, ...added }) })
      return measureLicenses(repo.dir, repo.base, budget)
    }
    const unproven = await measure({ apache: ['apache@1.0.0', '', {}] })
    expect(unproven.verdict).toBe('not_measured')
    expect(unproven.note).toContain('gone@1.0.0')
    expect(unproven.note).not.toContain('other-os')
    expect(await measure({ gpl: ['gpl@1.0.0', '', {}] })).toMatchObject({ verdict: 'regressed' })
    expect(await measure({ bare: ['bare@1.0.0', '', {}] })).toMatchObject({ verdict: 'regressed' })
    const { gone: _gone, ...installable } = retained
    expect(await measure({ apache: ['apache@1.0.0', '', {}] }, installable)).toMatchObject({ verdict: 'regressed' })
  } finally {
    repo.cleanup()
  }
})

test('a package this platform cannot install is not measured rather than a regression', async () => {
  const repo = createRepo({ 'bun.lock': lock({ known: ['known@1.0.0', '', {}] }) })
  try {
    repo.write({
      'bun.lock': lock({
        known: ['known@1.0.0', '', {}],
        '@fixture/other-os': ['@fixture/other-os@1.0.0', '', { os: otherOs, cpu: 'arm64' }, 'sha512-x'],
      }),
      'node_modules/known/package.json': manifest('known', 'MIT'),
    })
    const metric = await measureLicenses(repo.dir, repo.base, budget)
    expect(metric.verdict).toBe('not_measured')
    expect(metric.note).toContain('@fixture/other-os@1.0.0')
    expect(metric.note).toContain('cannot be installed')
  } finally {
    repo.cleanup()
  }
})

test('platform restrictions follow npm os and cpu semantics', () => {
  expect(platformReason({ os: ['darwin'], cpu: ['arm64'] }, 'linux', 'x64')).toContain('darwin')
  expect(platformReason({ os: ['darwin'], cpu: ['arm64'] }, 'darwin', 'arm64')).toBeUndefined()
  expect(platformReason({ os: ['!win32'] }, 'win32', 'x64')).toBeDefined()
  expect(platformReason({ os: ['!win32'] }, 'linux', 'x64')).toBeUndefined()
  expect(platformReason({}, 'linux', 'x64')).toBeUndefined()
})

test('unreadable packages never hide a regression but otherwise leave the metric unmeasured', () => {
  const unreadable = { id: 'gone@1.0.0', license: null, unreadable: 'not installed' }
  const bad = { id: 'bad@1.0.0', license: 'GPL-3.0-only' }
  const packages = (added: { id: string; license: string | null; unreadable?: string }[]) => [
    { workspace: 'cli', known: new Set<string>(), added },
  ]
  expect(licenseMetric(packages([unreadable]), budget)).toMatchObject({ verdict: 'not_measured' })
  expect(licenseMetric(packages([unreadable, bad]), budget)).toMatchObject({ verdict: 'regressed' })
})

test('an untracked lockfile is measured like a staged one', async () => {
  const repo = createRepo({ 'README.md': 'x' })
  try {
    repo.write({
      'bun.lock': lock({ gpl: ['gpl@1.0.0', '', {}] }),
      'node_modules/gpl/package.json': manifest('gpl', 'GPL-3.0-only'),
    })
    expect(await measureLicenses(repo.dir, repo.base, budget)).toMatchObject({ verdict: 'regressed', head: 1 })
  } finally {
    repo.cleanup()
  }
})
