/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { http } from '../../../src/lib/http'

/** Fail before contacting Keycloak if a required setting is missing. */
const required = (name: string) => {
  const value = process.env[name]
  if (!value) throw new Error(`Missing ${name}`)
  return value
}

const keycloakUrl = required('KEYCLOAK_URL').replace(/\/+$/, '')
const realmUrl = `${keycloakUrl}/admin/realms/acme`
const providerType = 'org.keycloak.storage.UserStorageProvider'
const providerId = 'keycloak-scim-outbound'
const config = {
  baseUrl: [required('SCIM_BASE_URL')],
  token: [required('SCIM_TOKEN')],
  userNameStrategy: ['username'],
  deprovisionAction: ['deactivate'],
  lookupMode: ['externalId'],
  adoptExisting: ['false'],
  discoverSchema: ['true'],
  syncEmail: ['true'],
  syncGroups: ['true'],
  enabled: ['true'],
}

const body = new URLSearchParams({
  client_id: 'admin-cli',
  grant_type: 'password',
  username: process.env.KC_ADMIN_USER || 'admin',
  password: required('KC_ADMIN_PASSWORD'),
})
const token = await http
  .post(`${keycloakUrl}/realms/master/protocol/openid-connect/token`, { body })
  .json<{ access_token: string }>()
const headers = { Authorization: `Bearer ${token.access_token}` }

type Component = { id: string; providerId: string; config: Record<string, string[]> }

/** Reuse the component even if the operator gave it a different name in the console. */
const setTarget = async () => {
  const url = `${realmUrl}/components`
  const components = await http.get(url, { headers, searchParams: { type: providerType } }).json<Component[]>()
  const targets = components.filter((component) => component.providerId === providerId)
  if (targets.length > 1) throw new Error('Multiple SCIM targets in ACME. Check User Federation.')
  const [target] = targets
  if (target) {
    await http.put(`${url}/${target.id}`, { headers, json: { ...target, config: { ...target.config, ...config } } })
    return target.id
  }

  const realm = await http.get(realmUrl, { headers }).json<{ id: string }>()
  const created = await http.post(url, {
    headers,
    json: { name: 'thunderbolt', providerId, providerType, parentId: realm.id, config },
  })
  const id = created.headers.get('location')?.split('/').pop()
  if (!id) throw new Error('Keycloak did not return the new SCIM target ID')
  return id
}

const targetId = await setTarget()
const { added, updated, removed, failed } = await http
  .post(`${realmUrl}/user-storage/${targetId}/sync?action=triggerFullSync`, { headers })
  .json<{ added: number; updated: number; removed: number; failed: number }>()
console.log('ACME full sync', { added, updated, removed, failed })
