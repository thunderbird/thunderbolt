/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Wire contract shared by backend (`backend/src/agents/routes.ts`) and frontend
 * (`src/dal/agents.ts`, `src/db/seeding/seed-agents.ts`) for the ACP feature.
 *
 * Both ends consume the same shape — drift here is silent breakage, so every
 * identifier the discovery response carries lives in one place.
 */

export type AgentType = 'built-in' | 'remote-acp' | 'managed-acp' | 'managed-http'

/** Kinds the backend serves itself, stored in the local-only `agents_system`
 *  table. An allowlist: a newer backend's unknown kind is never stored. */
export const systemAgentTypes = ['managed-acp', 'managed-http'] as const satisfies readonly AgentType[]
export type SystemAgentType = (typeof systemAgentTypes)[number]

/** Kinds a user-added row in the synced `agents` table may have. `type` syncs in
 *  plaintext, so a row carrying any other kind is clamped back to `remote-acp`. */
export const customAgentTypes = ['remote-acp', 'managed-acp'] as const satisfies readonly AgentType[]
export type CustomAgentType = (typeof customAgentTypes)[number]

export type AgentTransport = 'in-process' | 'websocket' | 'http'

/*
 * The ACP handshake: the member's adapter and the backend's org agent probe share the protocol
 * version and timeout, so the probe proves what members send. The two SDKs are pinned apart, so the
 * protocol version is ours, not either SDK's `PROTOCOL_VERSION`.
 */

/** How the backend's org agent probe names itself in an ACP `initialize`; the app sends `getClientInfo()`. */
export const acpClientInfo = { name: 'thunderbolt', version: '0.2.0' } as const

/** The ACP protocol version Thunderbolt speaks. */
export const acpProtocolVersion = 1

/** How long an ACP handshake may take, from connecting to `session/new`. */
export const acpHandshakeTimeoutMs = 30_000

type AgentDescriptorBase = {
  id: string
  name: string
  url: string
  description: string | null
  icon: string | null
  isSystem: 0 | 1
  /** Set by the server on agents anonymous sessions may discover and use. */
  anonymousSafe?: boolean
}

/** Descriptor returned by `GET /agents` for remote (`remote-acp`),
 *  server-managed (`managed-acp`) and server-hosted (`managed-http`) agents.
 *  The built-in agent is never on the wire — it is a hardcoded frontend
 *  constant in `src/defaults/agents.ts`. `managed-http` agents carry a
 *  server-relative path (e.g. `/v1/agent/chat`) as `url` rather than `ws(s)://`;
 *  the client joins it under the backend root, so a reverse-proxy prefix survives. */
export type RemoteAgentDescriptor =
  | (AgentDescriptorBase & { type: 'remote-acp' | 'managed-acp'; transport: 'websocket' })
  | (AgentDescriptorBase & { type: 'managed-http'; transport: 'http' })

/** Envelope for `GET /agents`. `version` lets us evolve the shape later;
 *  `allowCustomAgents` mirrors backend `ALLOW_CUSTOM_AGENTS` env so the UI can
 *  hide the "+ Add Custom Agent" button per deployment. */
export type AgentDiscoveryResponse = {
  version: '1'
  agents: RemoteAgentDescriptor[]
  allowCustomAgents: boolean
  /** Agent new threads should default to. Always one of `agents`, so it is only
   *  present when the caller can actually see it. Absent = built-in default. */
  defaultAgentId?: string
}
