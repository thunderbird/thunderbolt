/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import acme from './keycloak/realms/acme.json'
import ops from './keycloak/realms/tbdemo-ops.json'

test('Keycloak and the outbound extension use the tested build pins', () => {
  const lock = parseEnv(readFileSync(`${import.meta.dir}/../../../e2e/keycloak/extension.lock`, 'utf8'))
  const lines = readFileSync(`${import.meta.dir}/keycloak/Dockerfile`, 'utf8').split('\n')
  for (const key of ['KEYCLOAK_IMAGE', 'MAVEN_IMAGE', 'EXTENSION_REPO', 'EXTENSION_COMMIT']) {
    expect(lines).toContain(`ARG ${key}=${lock[key]}`)
  }
})

for (const realm of [ops, acme]) {
  test(`${realm.realm} users have verified emails, complete profiles and account access`, () => {
    for (const user of realm.users) {
      expect(user.emailVerified).toBe(true)
      expect(user.email).toMatch(/^[^@]+@[^@]+$/)
      expect(user.firstName).toMatch(/\S/)
      expect(user.lastName).toMatch(/\S/)
      expect(user.realmRoles).toEqual([`default-roles-${realm.realm}`])
    }
  })

  test(`${realm.realm} reads client secrets and passwords from the environment`, () => {
    const placeholder = /^\$\{[A-Z_]+\}$/
    expect(realm.clients).toHaveLength(1)
    for (const client of realm.clients) {
      expect(client.secret).toMatch(placeholder)
      expect(client.webOrigins).toEqual(['${TBDEMO_APP_URL}'])
    }
    for (const user of realm.users) {
      expect(user.credentials).toHaveLength(1)
      for (const credential of user.credentials) expect(credential.value).toMatch(placeholder)
    }
  })
}

test('the two clients use their own SSO callbacks', () => {
  expect(ops.clients[0].redirectUris).toEqual(['${TBDEMO_API_URL}/v1/api/auth/sso/callback/sso'])
  expect(acme.clients[0].redirectUris).toEqual(['${TBDEMO_API_URL}/v1/api/auth/sso/callback/*'])
})

test('ACME starts with five members in the imported groups', () => {
  expect(acme.realm).toBe('acme')
  expect(acme.users).toHaveLength(5)
  expect(Object.fromEntries(acme.users.map((user) => [user.username, user.groups]))).toEqual({
    'maya.chen': ['/Engineering'],
    'diego.alvarez': ['/Engineering'],
    'aisha.okafor': ['/Engineering', '/Sales'],
    'priya.raman': ['/Legal'],
    'tom.becker': ['/Sales'],
  })
  const paths = acme.groups.map((group) => `/${group.name}`)
  for (const user of acme.users) {
    expect(user.email).toBe(`${user.username}@acme.example`)
    for (const group of user.groups) expect(paths).toContain(group)
  }
})

test('only ACME sends SCIM events', () => {
  expect(ops.realm).toBe('tbdemo-ops')
  expect(ops.users.map((user) => user.email)).toEqual(['ops@tbdemo.example'])
  expect(ops.eventsListeners).not.toContain('keycloak-scim-outbound')
  expect(acme.eventsListeners).toContain('keycloak-scim-outbound')
})

type Resource = {
  name: string
  plan?: string
  runtime?: string
  envVars: { key?: string; value?: string; fromGroup?: string; sync?: boolean }[]
}

const source = readFileSync(`${import.meta.dir}/../../../render.yaml`, 'utf8')
const { services, databases, envVarGroups } = Bun.YAML.parse(source) as {
  services: Resource[]
  databases: { name: string; plan: string }[]
  envVarGroups: Resource[]
}
const byName = Object.fromEntries(services.map((service) => [service.name, service]))

test('the demo deploys manually from the demo branch', () => {
  expect(source).not.toContain('thunderbolt-api')
  expect(source).not.toContain('OIDC_ISSUER')
  for (const resource of [...services, ...databases, ...envVarGroups])
    expect(resource.name).toStartWith('haystack-full-')
  for (const service of services) {
    expect(service).toMatchObject({
      branch: 'ital0/chore-render-demo-usage-limits',
      autoDeployTrigger: 'off',
      repo: 'https://github.com/thunderbird/thunderbolt',
    })
  }
  expect(Object.fromEntries(services.map(({ name, plan, runtime }) => [name, plan ?? runtime]))).toEqual({
    'haystack-full-api': '0.5c-512mb',
    'haystack-full-admin': 'free',
    'haystack-full-agent': 'free',
    'haystack-full-idp': '1c-2g',
    'haystack-full-web': 'static',
  })
  expect(databases).toMatchObject([{ name: 'haystack-full-db', plan: 'free' }])
  expect(databases[0]).not.toHaveProperty('ipAllowList')
})

test('only the backend services receive the proxy setting and backend secrets', () => {
  const backend = envVarGroups.find(({ name }) => name === 'haystack-full-backend')
  expect(backend?.envVars).toContainEqual({ key: 'TRUSTED_PROXY', value: 'cloudflare' })
  for (const { name, envVars } of services) {
    const groups = envVars.flatMap(({ fromGroup }) => fromGroup ?? []).sort()
    if (name === 'haystack-full-api' || name === 'haystack-full-admin') {
      expect(groups).toEqual(['haystack-full-backend', 'haystack-full-oidc-client'])
    } else {
      expect(groups).toEqual(name === 'haystack-full-idp' ? ['haystack-full-oidc-client'] : [])
    }
  }
})

test('Keycloak receives every realm placeholder at import', () => {
  const client = envVarGroups.find(({ name }) => name === 'haystack-full-oidc-client')
  const keys = [...byName['haystack-full-idp'].envVars, ...(client?.envVars ?? [])].map(({ key }) => key)
  for (const [, key] of JSON.stringify([ops, acme]).matchAll(/\$\{([A-Z_]+)\}/g)) expect(keys).toContain(key)
})

test('the agent alone receives its key and path secret', () => {
  for (const key of ['ANTHROPIC_API_KEY', 'AGENT_PATH_SECRET']) {
    expect(byName['haystack-full-agent'].envVars).toContainEqual({ key, sync: false })
    const owners = [...services, ...envVarGroups].filter(({ envVars }) => envVars.some((entry) => entry.key === key))
    expect(owners.map(({ name }) => name)).toEqual(['haystack-full-agent'])
  }
})

test('the app uses the demo API and the demo declares no Haystack settings', () => {
  expect(byName['haystack-full-web'].envVars).toContainEqual({ key: 'VITE_THUNDERBOLT_CLOUD_SERVICE_URL', sync: false })
  const api = byName['haystack-full-api'].envVars
  expect(api).toContainEqual({ key: 'WEB_CONCURRENCY', value: '1' })
  expect(api).toContainEqual({ key: 'DISABLE_BUILT_IN_AGENT', value: 'true' })
  const haystackKeys = [...services, ...envVarGroups].flatMap(({ envVars }) =>
    envVars.flatMap(({ key }) => (key?.startsWith('HAYSTACK_') ? key : [])),
  )
  expect(haystackKeys).toEqual([])
})
