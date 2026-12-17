/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test } from 'bun:test'
import * as aws from '@pulumi/aws'
import * as pulumi from '@pulumi/pulumi'
import { createServices } from './services'
import { adminIngress, createVpc } from './vpc'

type Created = { type: string; name: string; inputs: Record<string, unknown> }
const created: Created[] = []
const waiting = new Map<string, { names: string[]; done: () => void }>()

pulumi.runtime.setMocks(
  {
    newResource: ({ type, name, inputs }) => {
      created.push({ type, name, inputs })
      for (const [key, { names, done }] of waiting) {
        if (names.every((wanted) => created.some((resource) => resource.name === wanted))) {
          waiting.delete(key)
          done()
        }
      }
      return { id: name, state: { ...inputs, arn: `arn:${name}`, name } }
    },
    call: () => ({ region: 'us-east-1' }),
  },
  'services-test',
  'enterprise',
  false,
)

/** Resolve once every named resource has registered, then return its inputs by name. */
const registered = async (names: string[]) => {
  await new Promise<void>((done) => waiting.set(names.join(), { names, done }))
  return (name: string) => created.find((resource) => resource.name === name)?.inputs
}

type Rule = { protocol: string; fromPort: number; toPort: number; cidrBlocks?: string[]; securityGroups?: string[] }

test('the admin security group admits port 8001 only from the configured ranges', () => {
  expect(adminIngress([])).toEqual([])
  expect(adminIngress(['10.8.0.0/16'])).toEqual([
    { protocol: 'tcp', fromPort: 8001, toPort: 8001, cidrBlocks: ['10.8.0.0/16'] },
  ])
})

test('the admin server may reach Postgres, and stacks without one get no admin group', async () => {
  createVpc('with-admin', false, ['10.8.0.0/16'])
  createVpc('without-admin')
  const inputs = await registered(['with-admin-services-sg', 'without-admin-services-sg'])

  expect(inputs('with-admin-services-sg')?.ingress as Rule[]).toContainEqual({
    protocol: 'tcp',
    fromPort: 5432,
    toPort: 5432,
    securityGroups: ['with-admin-admin-sg'],
  })
  expect(created.some((resource) => resource.name === 'without-admin-admin-sg')).toBe(false)
  expect(inputs('without-admin-services-sg')?.ingress as Rule[]).toHaveLength(2)
})

test('the admin service runs privately in admin mode, with no load balancer', async () => {
  const listener = new aws.lb.Listener('listener', { loadBalancerArn: 'alb', defaultActions: [] })
  const targetGroup = (service: string) => new aws.lb.TargetGroup(`${service}-tg`, { port: 8080, protocol: 'HTTP' })
  const discovery = (service: string) => new aws.servicediscovery.Service(`${service}-discovery`, { name: service })
  const secret = pulumi.output('secret')
  createServices({
    name: 'ent',
    cluster: new aws.ecs.Cluster('cluster'),
    logGroup: new aws.cloudwatch.LogGroup('logs'),
    privateSubnetIds: ['private-a'],
    servicesSgId: 'services-sg',
    efsId: 'efs',
    pgAccessPointId: 'ap',
    images: {
      frontend: 'fe',
      backend: 'be',
      postgres: 'pg',
      keycloak: 'kc',
      powersync: 'ps',
      marketing: 'mk',
    },
    secrets: {
      postgresPassword: secret,
      keycloakAdminPassword: secret,
      oidcClientSecret: secret,
      powersyncJwtSecret: secret,
      betterAuthSecret: secret,
      secretsEncryptionKey: secret,
      powersyncDbPassword: secret,
      anthropicApiKey: secret,
      fireworksApiKey: secret,
      thunderboltInferenceApiKey: secret,
      exaApiKey: secret,
      tinfoilApiKey: secret,
    },
    publicUrls: { marketing: 'https://m', app: 'https://a', api: 'https://api', auth: 'https://auth', powersync: 'https://ps' },
    minAppVersion: '',
    cliDeviceRegistrationEnabled: false,
    confidentialApiKeysEnabled: false,
    branding: '',
    admin: { sgId: 'admin-sg', apiUrl: 'https://admin.internal.example.com/v1', trustedProxy: '2' },
    albListener: listener,
    targetGroups: {
      frontend: targetGroup('frontend'),
      backend: targetGroup('backend'),
      keycloak: targetGroup('keycloak'),
      powersync: targetGroup('powersync'),
      marketing: targetGroup('marketing'),
    },
    discoveryServices: Object.fromEntries(
      ['postgres', 'powersync', 'keycloak', 'backend', 'admin', 'frontend', 'marketing'].map((service) => [
        service,
        discovery(service),
      ]),
    ),
  })
  const inputs = await registered(['ent-admin-svc', 'ent-admin-task', 'ent-be-task'])

  const service = inputs('ent-admin-svc')!
  expect(service.loadBalancers).toBeUndefined()
  expect(service.networkConfiguration).toEqual({
    subnets: ['private-a'],
    securityGroups: ['admin-sg'],
    assignPublicIp: false,
  })
  expect(service.serviceRegistries).toEqual({ registryArn: 'arn:admin-discovery' })

  type Container = { command?: string[]; environment: { name: string; value: string }[]; image: string }
  const [admin] = JSON.parse(inputs('ent-admin-task')?.containerDefinitions as string) as Container[]
  const [backend] = JSON.parse(inputs('ent-be-task')?.containerDefinitions as string) as Container[]
  expect(admin?.image).toBe('be')
  expect(admin?.command).toEqual(['admin'])
  expect(admin?.environment).toContainEqual({ name: 'ADMIN_PORT', value: '8001' })
  // Its own proxy setting, not the backend's ALB hop.
  expect(admin?.environment).toContainEqual({ name: 'TRUSTED_PROXY', value: '2' })
  expect(backend?.environment).toContainEqual({ name: 'TRUSTED_PROXY', value: '1' })
  const keySecretNames = (c: unknown) => (c as { secrets: { name: string }[] }).secrets.map((x) => x.name)
  expect(keySecretNames(backend)).toContain('SECRETS_ENCRYPTION_KEY')
  expect(keySecretNames(admin)).toContain('SECRETS_ENCRYPTION_KEY')
  expect(backend?.environment).toContainEqual({ name: 'ADMIN_API_URL', value: 'https://admin.internal.example.com/v1' })
})
