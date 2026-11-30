/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Public entry point for the chat layer. Given an `Agent` row + a
 * connection-scoped context, return an `AgentAdapter` whose `fetch(init, ctx)`
 * produces a streaming `Response` shaped for the AI SDK.
 *
 *   - `built-in` → wraps `aiFetchStreamingResponse` (no ACP wire).
 *   - `managed-http` → posts the chat body to a server-hosted agent that
 *     already streams the AI SDK UI message protocol (no ACP wire).
 *   - `remote-acp` / `managed-acp` → opens transport + ACP `initialize`.
 *
 * The chat layer caches ONE adapter per agent (see `src/acp/adapter-cache.ts`)
 * and reuses it across every thread that targets that agent. Per-thread ACP
 * sessions, permission prompts, and side-effect sinks are supplied on each
 * `adapter.fetch(init, ctx)` call — not here — so a single connection can
 * multiplex many threads. The cache tears the adapter down via
 * `adapter.disconnect()` only on real teardown (agent delete / config edit /
 * sign-out), never on thread switch.
 */

import type { HttpClient } from '@/lib/http'
import type { FetchFn } from '@/lib/proxy-fetch'
import type { Agent, AgentAdapter } from '@/types/acp'
import { getAllSkills } from '@/dal'
import { isAgentActive } from '@/dal/agents'
import { isOrgAgent, orgAgentTakesMemberSkills } from '@/dal/org-agents'
import { getDb } from '@/db/database'
import { createAgentUnavailableError } from '@/lib/error-utils'
import { selectEnabledSkillDefinitions } from '@/skills/skill-tool'
import type { AcpAdapterDeps } from './acp-adapter'
import type { AcpCommand } from './translators/acp-to-ai-sdk'
import type { BuiltInAdapterOptions } from './built-in-adapter'

/** Connection-scoped context handed to {@link connectToAgent}. Deliberately
 *  carries only what's needed to OPEN a connection — per-thread fields travel
 *  on each `adapter.fetch` call instead, so one connection serves many threads. */
export type ConnectToAgentContext = {
  httpClient: HttpClient
  getProxyFetch: () => FetchFn
  /** Agent-level sink for the commands the agent advertises. Stable + stateless
   *  (writes to the global commands store keyed by agent id), so it doesn't
   *  matter whether the first connect comes from a send or a warm-up. */
  onAvailableCommands?: (commands: AcpCommand[]) => void
}

export type ConnectToAgentDeps = BuiltInAdapterOptions & AcpAdapterDeps

/** Read enabled skills from same DAL source used by built-in agent. The Office skills stay behind by default: they
 *  teach the app's `run_office_script`, which an external agent does not have. Row ids stay behind too, off the wire. */
const getEnabledSkills = async () =>
  selectEnabledSkillDefinitions(await getAllSkills(getDb())).map(({ name, description, instruction }) => ({
    name,
    description,
    instruction,
  }))

/** The member's skills for `agent`'s sessions, read when each session starts: none for a sealed org agent. */
const skillsForAgent = (agent: Agent, getSkills: typeof getEnabledSkills): typeof getEnabledSkills =>
  isOrgAgent(agent) ? async () => ((await orgAgentTakesMemberSkills(getDb(), agent.id)) ? getSkills() : []) : getSkills

/**
 * Build an `AgentAdapter` for the given agent. Exhaustive over `AgentType`, so a
 * kind this build doesn't know throws instead of falling through to ACP.
 * `managed-http` posts the chat's history to the backend, so it is only taken
 * for a system agent; the synced `agents` table's plaintext `type` must never
 * be able to select it.
 *
 * Every new generation passes through here (a send, the commands warm-up, a
 * background rebuild), so an agent disabled or deleted since its caller read it
 * is refused before anything is dialed. The ACP adapter repeats the same check for
 * its handshake, its session requests and each prompt.
 */
export const connectToAgent = async (
  agent: Agent,
  ctx: ConnectToAgentContext,
  deps: ConnectToAgentDeps = {},
): Promise<AgentAdapter> => {
  const isActive = deps.isAgentActive ?? (() => isAgentActive(getDb(), agent))
  if (agent.type !== 'built-in' && !(await isActive())) {
    throw createAgentUnavailableError(agent.id)
  }
  switch (agent.type) {
    case 'built-in': {
      const { createBuiltInAdapter } = await import('./built-in-adapter')
      return createBuiltInAdapter(agent, deps)
    }
    case 'managed-http': {
      if (agent.isSystem !== 1) {
        throw new Error(`Refusing managed-http for non-system agent ${agent.id}`)
      }
      const { createManagedHttpAdapter } = await import('./managed-http-adapter')
      return createManagedHttpAdapter(agent)
    }
    case 'remote-acp':
    case 'managed-acp': {
      const { connectAcpAdapter } = await import('./acp-adapter')
      return connectAcpAdapter(
        agent,
        { httpClient: ctx.httpClient, onAvailableCommands: ctx.onAvailableCommands },
        {
          openTransport: deps.openTransport,
          ClientSideConnection: deps.ClientSideConnection,
          webSocketFactory: deps.webSocketFactory,
          textDeltaThrottleMs: deps.textDeltaThrottleMs,
          handshakeTimeoutMs: deps.handshakeTimeoutMs,
          getEnabledSkills: skillsForAgent(agent, deps.getEnabledSkills ?? getEnabledSkills),
          isAgentActive: isActive,
        },
      )
    }
    default: {
      const unknownType: never = agent.type
      throw new Error(`Unknown agent type ${String(unknownType)} for agent ${agent.id}`)
    }
  }
}
