/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { git, withWorkingTree } from './git'
import type { PlatformRestriction } from './license-data'
import { metricRow, type MetricDefinition } from './report'

type LicenseData = typeof import('./license-data')
type Manifest = NonNullable<ReturnType<LicenseData['parseManifest']>>

export type LicenseBudget = { denied: string[]; allowed: string[] }
/**
 * `unpinned` marks an installed copy that cannot be tied to the locked revision (git, tarball, file, link).
 * `bumped` marks a new version of a package the base already had: its previous licence is not installed.
 */
type AddedPackage = { id: string; license: string | null; unreadable?: string; unpinned?: boolean; bumped?: boolean }
/** `incomplete` names retained packages whose licence could not be read, so `known` may miss some in use. */
type PackageLicenses = { workspace: string; known: Set<string>; added: AddedPackage[]; incomplete?: string[] }

const lockfiles = ['bun.lock', 'backend/bun.lock', 'cli/bun.lock']

/** Turn Bun's scoped/nested placement key into its hoisted-install manifest path. */
export const packageManifestPath = (workspace: string, placement: string) => {
  const names = placement.match(/@[^/]+\/[^/]+|[^/]+/g)
  if (
    !names ||
    names.join('/') !== placement ||
    names.some(
      (name) =>
        !/^(@[\w.~%-]+\/)?[\w.~%-]+$/.test(name) || name.split('/').some((part) => part === '.' || part === '..'),
    )
  ) {
    throw new Error(`Invalid Bun lockfile placement: ${placement}`)
  }
  return join(workspace, 'node_modules', names.join('/node_modules/'), 'package.json')
}

/** Split a lock id into its package name and resolution, e.g. `@a/b@1.0.0` or `x@workspace:packages/x`. */
const splitId = (id: string) => {
  const at = id.indexOf('@', 1)
  return { name: id.slice(0, at), resolution: id.slice(at + 1) }
}

/** Registry resolutions are exact versions; workspace, git, file, link and tarball ones are not. */
const isRegistryVersion = (resolution: string) => /^\d+\.\d+\.\d+[^:/]*$/.test(resolution)

/** Read a manifest's licence when it is the named package, or undefined when it is missing or another package. */
const manifestLicense = (path: string, matches: (pkg: Manifest) => boolean, data: LicenseData) => {
  try {
    const pkg = data.parseManifest(readFileSync(path, 'utf8'))
    return pkg && matches(pkg) ? { license: pkg.license } : undefined
  } catch {
    return undefined
  }
}

/**
 * Read the licence of the lock's resolution: a workspace package from the repository, a registry package
 * from the installed manifest of the exact name@version, and any other from the installed manifest of the
 * same name, marked unpinned because the lock records no version to check it against. A package that
 * cannot be read is unreadable, naming the platform restriction if that is why.
 */
const readLicense = (
  workspace: string,
  id: string,
  placements: string[],
  data: LicenseData,
  restriction?: PlatformRestriction,
): Omit<AddedPackage, 'id'> => {
  const { name, resolution } = splitId(id)
  const notInstalled = data.platformReason(restriction) ?? 'not installed, so its licence could not be read'
  if (resolution.startsWith('workspace:')) {
    const path = join(workspace, resolution.slice('workspace:'.length), 'package.json')
    return manifestLicense(path, (pkg) => pkg.name === name, data) ?? { license: null, unreadable: notInstalled }
  }
  const registry = isRegistryVersion(resolution)
  const matches = (pkg: Manifest) => (registry ? `${pkg.name}@${pkg.version}` === id : pkg.name === name)
  const found = placements
    .map((placement) => manifestLicense(packageManifestPath(workspace, placement), matches, data))
    .filter((reading) => reading !== undefined)
  if (found.length === 0) {
    return { license: null, unreadable: notInstalled }
  }
  return { license: found.find(({ license }) => license)?.license ?? null, unpinned: !registry }
}

/** Report missing, explicitly denied, and unfamiliar licence declarations; unreadable or unverifiable ones never count as regressions. */
export const licenseMetric = (packages: PackageLicenses[], budget: LicenseBudget, missing: string[] = []) => {
  const definition: MetricDefinition = {
    id: 'licenses.new',
    group: 'licenses',
    label: 'New dependency licences',
    unit: 'packages',
    budget: `Readable and already present or allowed (${budget.allowed.length}); denied (${budget.denied.length}) override`,
  }
  const issues: string[] = []
  const unread = missing.map((workspace) => `${workspace} (missing node_modules)`)
  const totals = { added: 0 }
  for (const { added, known, workspace, incomplete = [] } of packages) {
    totals.added += added.length
    for (const { id, license, unreadable, unpinned, bumped } of added) {
      const subject = `${workspace}/${id}`
      const isNew = license !== null && !known.has(license) && !budget.allowed.includes(license)
      if (unreadable) {
        unread.push(`${subject} (${unreadable})`)
      } else if (unpinned) {
        // The copy on disk may be an older or newer revision than the lock: it proves nothing either way.
        unread.push(`${subject} (installed copy cannot be tied to the locked revision)`)
      } else if (!license) {
        issues.push(`${subject} (no readable licence)`)
      } else if (budget.denied.includes(license)) {
        issues.push(`${subject} (${license}, denied)`)
      } else if (isNew && bumped) {
        unread.push(`${subject} (${license} may be unchanged: the previous version is not installed)`)
      } else if (isNew && incomplete.length === 0) {
        issues.push(`${subject} (${license}, new licence)`)
      } else if (isNew) {
        unread.push(`${subject} (${license} may be new: unreadable retained ${incomplete.join(', ')})`)
      }
    }
  }
  const note = [issues.join('; '), unread.length > 0 ? `Not measured: ${unread.join('; ')}.` : '']
    .filter(Boolean)
    .join(' ')
  if (issues.length > 0) {
    return metricRow(definition, 0, totals.added, 'regressed', note)
  }
  return unread.length > 0
    ? metricRow(definition, null, null, 'not_measured', note)
    : metricRow(definition, 0, totals.added, 'unchanged')
}

/** Compare resolved versions in changed locks against the installations in those workspaces. */
export const measureLicenses = async (root: string, base: string, budget: LicenseBudget) => {
  const changed = new Set(
    withWorkingTree(root, (diff) => diff(['--no-renames', '--name-only', '-z', base, '--', ...lockfiles])).split('\0'),
  )
  const locks = lockfiles.filter((file) => changed.has(file) && existsSync(join(root, file)))
  if (locks.length === 0) {
    return licenseMetric([], budget)
  }
  // Loaded on demand: it needs an installed dependency, and CI runs this without one when no lock changed.
  const data = await import('./license-data')
  const { lockPackages, lockPlatforms } = data
  const packages: PackageLicenses[] = []
  const missing: string[] = []
  for (const lock of locks) {
    const workspace = dirname(lock)
    const directory = join(root, workspace)
    if (!statSync(join(directory, 'node_modules'), { throwIfNoEntry: false })?.isDirectory()) {
      missing.push(workspace)
      continue
    }
    const before = git(root, ['ls-tree', '--name-only', base, '--', lock])
      ? lockPackages(git(root, ['show', `${base}:${lock}`]))
      : new Map<string, string[]>()
    const text = readFileSync(join(root, lock), 'utf8')
    const after = lockPackages(text)
    const addedIds = [...after.keys()].filter((id) => !before.has(id)).sort()
    if (addedIds.length === 0) {
      continue
    }
    const platforms = lockPlatforms(text)
    const known = new Set<string>()
    const incomplete: string[] = []
    for (const [id, placements] of after) {
      if (!before.has(id)) {
        continue
      }
      const { license, unreadable, unpinned } = readLicense(directory, id, placements, data)
      if (license && !unpinned) {
        known.add(license)
      } else if (unpinned || (unreadable && !data.platformReason(platforms.get(id)))) {
        incomplete.push(id)
      }
    }
    const baseNames = new Set([...before.keys()].map((id) => splitId(id).name))
    const added = addedIds.map((id) => ({
      id,
      bumped: baseNames.has(splitId(id).name),
      ...readLicense(directory, id, after.get(id) ?? [], data, platforms.get(id)),
    }))
    packages.push({ workspace, added, known, incomplete })
  }
  return licenseMetric(packages, budget, missing)
}
