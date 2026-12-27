/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const root = resolve(import.meta.dir, '../..')

type ComposeService = {
  build?: unknown
  image?: string
  command?: string | string[]
  depends_on?: Record<string, { condition: string }>
  environment?: Record<string, unknown> | string[]
  ports?: string[]
}
type ComposeFile = { services: Record<string, ComposeService> }

const readCompose = (file: string) => Bun.YAML.parse(readFileSync(join(root, file), 'utf8')) as ComposeFile

/** Each service's NODE_ENV in a packaged Compose file, in either `environment` form. */
const nodeEnvsOf = (file: string) => {
  return Object.values(readCompose(file).services).flatMap(({ environment }) => {
    if (Array.isArray(environment)) {
      return environment
        .filter((entry) => entry.startsWith('NODE_ENV='))
        .map((entry) => entry.slice('NODE_ENV='.length))
    }
    return environment && 'NODE_ENV' in environment ? [String(environment.NODE_ENV)] : []
  })
}

// NODE_ENV=test accepts a fixed sign-in code. Only local test stacks may set it.
test.each(['deploy/docker-compose.yml', 'deploy/nightly-compose.yml'])(
  '%s never runs a service in test mode',
  (file) => {
    expect(nodeEnvsOf(file)).not.toContain('test')
  },
)

test('the backend image leaves out the dev-only backend/scripts', () => {
  const dockerfile = readFileSync(join(import.meta.dir, 'backend.Dockerfile'), 'utf8')
  const sources = [...dockerfile.matchAll(/^COPY (?:--\S+\s+)*(.+)$/gm)].flatMap(([, instruction]) =>
    instruction!.trim().split(/\s+/).slice(0, -1),
  )

  expect(sources.length).toBeGreaterThan(0)
  expect(sources.filter((source) => source === 'backend' || source.startsWith('backend/scripts'))).toEqual([])
})

test('no backend source imports the dev-only backend/scripts', async () => {
  const backend = join(root, 'backend')
  const scripts = join(backend, 'scripts')
  const importers: string[] = []
  for await (const file of new Bun.Glob('src/**/*.{ts,tsx}').scan({ cwd: backend })) {
    const text = readFileSync(join(backend, file), 'utf8')
    const specifiers = [...text.matchAll(/(?:from|import\()\s*['"](\.[^'"]+)['"]/g)].map((match) => match[1]!)
    if (specifiers.some((specifier) => resolve(backend, dirname(file), specifier).startsWith(`${scripts}/`))) {
      importers.push(file)
    }
  }
  expect(importers).toEqual([])
})

test('compose runs the admin server on loopback, after the backend has migrated, with no nginx route', () => {
  const { services } = readCompose('deploy/docker-compose.yml')
  const admin = services['admin-backend']!

  expect(admin.command).toBe('admin')
  expect(admin.ports).toEqual(['${ADMIN_BIND:-127.0.0.1}:${ADMIN_PORT:-8001}:8001'])
  expect(admin.depends_on).toEqual({ backend: { condition: 'service_healthy' } })
  // One build, run by both, so the admin server never runs other code than the migrator.
  expect(admin.build).toBeUndefined()
  expect(admin.image).toBe(services.backend?.image)
  // A TRUSTED_PROXY in .env describes the API's proxy, not the admin port's.
  expect(admin.environment).toHaveProperty('TRUSTED_PROXY', '')
  expect(services.backend?.environment).toHaveProperty('ADMIN_API_URL')
  expect(readFileSync(join(root, 'deploy/config/nginx.conf.template'), 'utf8')).not.toContain('8001')
})

/** Run the entrypoint with a stub `bun` that records each call instead of running it. */
const runEntrypoint = (args: string[], env: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), 'entrypoint-'))
  const log = join(dir, 'calls.log')
  writeFileSync(log, '')
  const stub = join(dir, 'bun')
  // `bun -e <script>` is logged with the database it waits on (`-` when it waits on none),
  // `bun run <file>` with the file.
  writeFileSync(
    stub,
    '#!/bin/sh\nif [ "$1" = run ]; then echo "run $2"; else echo "-e ${WAIT_URL:--}"; fi >> "$CALLS_LOG"\n',
  )
  chmodSync(stub, 0o755)
  const result = Bun.spawnSync(['sh', join(import.meta.dir, 'backend-entrypoint.sh'), ...args], {
    env: { PATH: `${dir}:/usr/bin:/bin`, CALLS_LOG: log, ...env },
  })
  return { exitCode: result.exitCode, calls: readFileSync(log, 'utf8').split('\n').filter(Boolean) }
}

const databases = { DATABASE_URL: 'postgresql://app@db/app', POSTGRES_ADMIN_URL: 'postgresql://superuser@db/postgres' }

test('the default mode prepares the database and starts the public API', () => {
  const { exitCode, calls } = runEntrypoint([], databases)
  expect(exitCode).toBe(0)
  // Wait on the superuser URL, create the databases, create the publication, start.
  expect(calls).toEqual(['-e postgresql://superuser@db/postgres', '-e -', '-e -', 'run src/index.ts'])
})

test('the default mode without POSTGRES_ADMIN_URL only waits and starts', () => {
  const { exitCode, calls } = runEntrypoint([], { DATABASE_URL: databases.DATABASE_URL })
  expect(exitCode).toBe(0)
  expect(calls).toEqual(['-e postgresql://app@db/app', 'run src/index.ts'])
})

test('admin mode waits on its own database URL and never touches POSTGRES_ADMIN_URL', () => {
  const { exitCode, calls } = runEntrypoint(['admin'], databases)
  expect(exitCode).toBe(0)
  expect(calls).toEqual(['-e postgresql://app@db/app', 'run src/admin-server.ts'])
})

test('admin mode is the same without POSTGRES_ADMIN_URL', () => {
  const { exitCode, calls } = runEntrypoint(['admin'], { DATABASE_URL: databases.DATABASE_URL })
  expect(exitCode).toBe(0)
  expect(calls).toEqual(['-e postgresql://app@db/app', 'run src/admin-server.ts'])
})

test('an unknown mode fails before doing anything', () => {
  const { exitCode, calls } = runEntrypoint(['migrate'], databases)
  expect(exitCode).toBe(64)
  expect(calls).toEqual([])
})

/** A Dockerfile's instructions, continuation lines joined, comments dropped. */
const instructionsOf = (file: string) =>
  readFileSync(join(root, file), 'utf8')
    .replace(/\\\n/g, ' ')
    .split('\n')
    .map((line) => line.trim().replace(/\s+/g, ' '))
    .filter((line) => line && !line.startsWith('#'))

test('the Render admin image builds the backend exactly as the backend image does', () => {
  const backend = instructionsOf('deploy/docker/backend.Dockerfile').filter(
    (line) => !/^(ENV|EXPOSE|USER|ENTRYPOINT) /.test(line),
  )
  const admin = instructionsOf('deploy/render/admin-tailscale/Dockerfile')

  expect(backend.length).toBeGreaterThan(5)
  expect(admin.slice(0, backend.length)).toEqual(backend)
  expect(admin).toContain('USER 1000')
})
