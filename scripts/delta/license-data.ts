/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { z } from 'zod'

const lockfile = z.object({ packages: z.record(z.string(), z.tuple([z.string().min(1)], z.unknown())) })
const platformList = z.union([z.string(), z.array(z.string())]).optional()
const lockInfo = z.object({ os: platformList, cpu: platformList })
const manifest = z.object({ name: z.string(), version: z.string().optional(), license: z.unknown().optional() })

export type PlatformRestriction = { os?: string[]; cpu?: string[] }

/** Read Bun's JSONC package map, grouping aliases and nested placements by resolved package version. */
export const lockPackages = (text: string) => {
  const { packages } = lockfile.parse(Bun.JSONC.parse(text))
  const byId = new Map<string, string[]>()
  for (const placement of Object.keys(packages).sort()) {
    const [id] = packages[placement]
    const placements = byId.get(id) ?? []
    placements.push(placement)
    byId.set(id, placements)
  }
  return byId
}

/** Read the `os`/`cpu` restrictions Bun records in the lock for platform-specific packages, by resolved id. */
export const lockPlatforms = (text: string) => {
  const { packages } = lockfile.parse(Bun.JSONC.parse(text))
  const byId = new Map<string, PlatformRestriction>()
  for (const [id, , info] of Object.values(packages)) {
    const { os, cpu } = lockInfo.safeParse(info).data ?? {}
    if (os || cpu) {
      byId.set(id, {
        os: os === undefined ? undefined : [os].flat(),
        cpu: cpu === undefined ? undefined : [cpu].flat(),
      })
    }
  }
  return byId
}

const allows = (list: string[] | undefined, value: string) =>
  !list || (!list.includes(`!${value}`) && (list.every((entry) => entry.startsWith('!')) || list.includes(value)))

/** Say why this platform cannot install a package, following npm's `os`/`cpu` rules, or undefined when it can. */
export const platformReason = (
  restriction: PlatformRestriction | undefined,
  platform: string = process.platform,
  arch: string = process.arch,
) =>
  allows(restriction?.os, platform) && allows(restriction?.cpu, arch)
    ? undefined
    : `cannot be installed on ${platform}-${arch} (os ${restriction?.os?.join('|') ?? 'any'}, cpu ${restriction?.cpu?.join('|') ?? 'any'})`

/** Read the package identity and licence from an installed manifest; a missing or non-string licence is null. */
export const parseManifest = (text: string) => {
  const pkg = manifest.safeParse(JSON.parse(text)).data
  if (!pkg) {
    return undefined
  }
  const license = typeof pkg.license === 'string' ? pkg.license.trim() : ''
  return { name: pkg.name, version: pkg.version, license: license || null }
}
