/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { OrgProviderConnection } from '@shared/org-connections'
import type { OrgModel } from '@shared/org-models'
import { orgPolicyDefaults } from '@shared/org-policies'
import type { FakeReply, FakeRequest } from '../../test-utils'

export const teamConnection: OrgProviderConnection = {
  id: 'conn-1',
  provider: 'custom',
  name: 'Team gateway',
  url: 'https://models.example.com/v1',
  origin: 'admin',
  enabled: true,
  credential: { set: true, last4: 'WXYZ' },
  config: {},
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
}

export const teamModel: OrgModel = {
  id: 'model-1',
  providerConnectionId: teamConnection.id,
  connectionName: teamConnection.name,
  provider: 'custom',
  connectionEnabled: true,
  name: 'Team Llama',
  model: 'llama-3.3',
  enabled: true,
  toolUsage: true,
  imageSupport: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
}

/** A fake org models API over in-memory rows; `refuse` answers a request instead of handling it. */
export const modelBackend = (
  refuse?: (request: FakeRequest) => FakeReply | Promise<FakeReply> | undefined,
  { models: initialModels = [teamModel], connections = [teamConnection] } = {},
) => {
  let models = initialModels
  let policies = orgPolicyDefaults
  return (request: FakeRequest): FakeReply | Promise<FakeReply> => {
    const refusal = refuse?.(request)
    if (refusal) {
      return refusal
    }
    const { method, path } = request
    if (path === 'admin/policies') {
      policies = method === 'PATCH' ? { ...policies, ...(request.body as object) } : policies
      return { body: policies }
    }
    if (path === 'admin/org-connections') {
      return { body: { items: connections } }
    }
    if (path === 'admin/catalog-models') {
      return { body: { items: [] } }
    }
    if (path === 'admin/org-models/catalog') {
      return {
        body: {
          ok: true,
          items: [
            { id: 'llama-3.3', name: 'Llama 3.3' },
            { id: 'qwen-3', name: 'Qwen 3', supportsImages: true },
          ],
        },
      }
    }
    if (path === 'admin/org-models/test') {
      return { body: { ok: true, toolSupport: 'supported' } }
    }
    if (path === 'admin/org-models') {
      if (method === 'GET') {
        return { body: { items: models } }
      }
      const body = request.body as { models: { model: string; name: string }[] }
      const created = body.models.map((entry, index) => ({ ...teamModel, ...entry, id: `model-new-${index}` }))
      models = [...models, ...created]
      return { body: { items: created } }
    }
    const id = path.split('/')[2]
    if (method === 'PATCH') {
      models = models.map((model) => (model.id === id ? { ...model, ...(request.body as object) } : model))
      return { body: models.find((model) => model.id === id) }
    }
    models = models.filter((model) => model.id !== id)
    return { status: 204 }
  }
}
