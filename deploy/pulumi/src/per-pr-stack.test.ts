/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test } from 'bun:test'
import * as pulumi from '@pulumi/pulumi'
import { adminRulePriority, createPerPrStack, powersyncRulePriority } from './per-pr-stack'
import type { SharedStackOutputs } from './shared'

type Created = { type: string; name: string; inputs: Record<string, unknown> }
const created: Created[] = []

/** Resources each test reads; `deploy` resolves once a stack has registered all of them. */
const required = [
  'be-task',
  'admin-task',
  'admin-svc',
  'host-admin-rule',
  'cname-admin',
  'database-url-version',
  'powersync-storage-url-version',
  'exec-secrets-policy',
  'frontend-tg',
  'backend-tg',
  'marketing-tg',
  'powersync-tg',
  'admin-tg',
]
const waiting = new Map<string, () => void>()

pulumi.runtime.setMocks(
  {
    newResource: ({ type, name, inputs }) => {
      created.push({ type, name, inputs })
      for (const [prefix, done] of waiting) {
        if (required.every((resource) => created.some((r) => r.name === `${prefix}-${resource}`))) {
          waiting.delete(prefix)
          done()
        }
      }
      return { id: name, state: { ...inputs, arn: `arn:${name}`, result: `random-${name}` } }
    },
    call: () => ({ region: 'us-east-1', secretString: 'x' }),
  },
  'per-pr-stack-test',
  'preview-pr-7',
  false,
)

/** Secret inputs arrive wrapped as `{ <sig>: …, value }`. */
const plain = (input: unknown) => (typeof input === 'object' && input && 'value' in input ? input.value : input)

const shared = new Proxy({} as SharedStackOutputs, {
  get: (_, key: string) => pulumi.output(key === 'postgresPort' ? 5432 : key),
})

/** Create a stack and resolve the inputs of every resource it registered. */
const deploy = async (prefix: string, forkPreview: boolean) => {
  const registered = new Promise<void>((done) => waiting.set(prefix, done))
  createPerPrStack({
    stackName: 'preview-pr-7',
    name: prefix,
    version: 'v',
    imagePrefix: 'ghcr.io/x',
    hostnames: { marketing: 'm', app: 'a', api: 'api', powersync: 'ps', admin: 'adm' },
    cloudflareZoneId: 'zone',
    cloudflareApiToken: pulumi.output('token'),
    shared,
    betterAuthSecret: pulumi.output('secret'),
    secretsEncryptionKey: pulumi.output('key'),
    minAppVersion: '',
    cliDeviceRegistrationEnabled: false,
    confidentialApiKeysEnabled: false,
    forkPreview,
    email: { from: 'previews@example.com', resendApiKey: pulumi.output('resend-key') },
    branding: '',
  })
  await registered
  const mine = created.filter((resource) => resource.name.startsWith(`${prefix}-`))
  const byName = (name: string) => mine.find((resource) => resource.name === `${prefix}-${name}`)?.inputs
  const containersOf = (task: string) =>
    JSON.parse(byName(task)?.containerDefinitions as string) as {
      name: string
      command?: string[]
      dependsOn?: { containerName: string; condition: string }[]
      environment?: { name: string; value: string }[]
      secrets: { name: string; valueFrom: string }[]
    }[]
  return { byName, containers: containersOf('be-task'), adminContainers: containersOf('admin-task') }
}

test('only the db-init container gets the superuser password', async () => {
  const { byName, containers } = await deploy('same-repo', false)
  const [dbInit, backend] = containers

  expect(dbInit?.name).toBe('db-init')
  // The superuser connects into a database the role owns, so the role's search_path must not apply.
  expect(dbInit?.environment).toContainEqual({ name: 'PGOPTIONS', value: '-c search_path=pg_catalog,pg_temp' })
  expect(backend?.dependsOn).toEqual([{ containerName: 'db-init', condition: 'SUCCESS' }])
  for (const container of containers) {
    const usesAdmin = container.secrets.some((secret) => secret.valueFrom === 'postgresAdminPasswordSecretArn')
    expect(usesAdmin).toBe(container.name === 'db-init')
    expect(container.secrets.map((secret) => secret.name)).not.toContain('POSTGRES_ADMIN_URL')
  }

  for (const secret of ['database-url-version', 'powersync-storage-url-version']) {
    expect(plain(byName(secret)?.secretString)).toStartWith(
      'postgresql://preview_pr_7:random-same-repo-db-role-password@',
    )
  }
  expect(backend?.secrets.map((secret) => secret.name)).toEqual(
    expect.arrayContaining(['EXA_API_KEY', 'RESEND_API_KEY']),
  )
  expect(backend?.secrets.map((secret) => secret.name)).toContain('SECRETS_ENCRYPTION_KEY')
  expect(plain(byName('secrets-encryption-key-version')?.secretString)).toBe('key')
})

test('a fork preview gets no Exa or Tinfoil key', async () => {
  const { byName, containers } = await deploy('fork', true)
  const names = containers.flatMap((container) => container.secrets.map((secret) => secret.name))
  expect(names).not.toContain('EXA_API_KEY')
  expect(names).not.toContain('TINFOIL_API_KEY')
  expect(names).not.toContain('RESEND_API_KEY')
  const policy = byName('exec-secrets-policy')?.policy as string
  expect(policy).not.toContain('exaApiKeySecretArn')
  expect(policy).not.toContain('tinfoilApiKeySecretArn')
})

test('a preview publishes the admin server on its own host and points the backend at it', async () => {
  const { byName, containers, adminContainers } = await deploy('admin', false)
  const backend = containers.find((container) => container.name === 'backend')!
  const [admin] = adminContainers

  expect(backend.environment).toContainEqual({ name: 'ADMIN_API_URL', value: 'https://adm/v1' })
  expect(adminContainers).toHaveLength(1)
  expect(admin?.command).toEqual(['admin'])
  expect(admin?.environment).toContainEqual({ name: 'ADMIN_PORT', value: '8001' })
  // Same settings and secrets as the backend, apart from the port and the URL that points at itself.
  const differs = ['PORT', 'ADMIN_PORT', 'ADMIN_API_URL']
  const settings = (env: { name: string; value: string }[] = []) => env.filter(({ name }) => !differs.includes(name))
  expect(settings(admin?.environment)).toEqual(settings(backend.environment))
  expect(admin?.secrets).toEqual(backend.secrets)

  const rule = byName('host-admin-rule') as { conditions: { hostHeader: { values: string[] } }[] } | undefined
  expect(rule?.conditions).toEqual([{ hostHeader: { values: ['adm'] } }])
  expect(byName('cname-admin')).toMatchObject({ name: 'adm', proxied: true })
  expect(byName('admin-svc')?.loadBalancers).toEqual([
    { targetGroupArn: 'arn:admin-admin-tg', containerName: 'admin', containerPort: 8001 },
  ])
})

test('every target group of a preview drains for 5 seconds, not the AWS default of 300', async () => {
  await deploy('drain', false)
  const targetGroups = created.filter(
    ({ type, name }) => type === 'aws:lb/targetGroup:TargetGroup' && name.startsWith('drain-'),
  )
  expect(targetGroups.map(({ inputs }) => inputs.deregistrationDelay)).toEqual([5, 5, 5, 5, 5])
})

test('the admin rule never takes the PowerSync rule priority of a nearby PR', () => {
  const stacks = Array.from({ length: 600 }, (_, i) => `preview-pr-${1500 + i}`)
  const powersync = new Set(stacks.map(powersyncRulePriority))
  const admin = stacks.map(adminRulePriority)
  expect(new Set(admin).size).toBe(stacks.length)
  expect(admin.filter((priority) => powersync.has(priority))).toEqual([])
  expect(Math.min(...admin)).toBeGreaterThan(48099)
  expect(Math.max(...admin)).toBeLessThanOrEqual(50000)
})

test('the documented collision: an admin rule meets the PowerSync rule of the PR 950 numbers later', () => {
  expect(adminRulePriority('preview-pr-1000')).toBe(powersyncRulePriority('preview-pr-1950'))
  expect(adminRulePriority('preview-pr-1000')).not.toBe(powersyncRulePriority('preview-pr-1949'))
  expect(adminRulePriority('preview-pr-1000')).not.toBe(powersyncRulePriority('preview-pr-1951'))
})
