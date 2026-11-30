/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { customAgentTypes } from './acp-types'

/** A sealed agent runs as shipped; an extensible one also takes the member's skills and MCP servers. */
export const orgAgentCategories = ['sealed', 'extensible'] as const

export type OrgAgentCategory = (typeof orgAgentCategories)[number]

/** Resource types an admin grants to groups. Every other type is open to every member with access. */
export const orgGrantableResourceTypes = ['agent'] as const

export type OrgGrantableResourceType = (typeof orgGrantableResourceTypes)[number]

/**
 * What an agent said about itself when it was saved: the ACP `initialize` reply, plus the modes and
 * models of a `session/new`.
 */
export type OrgAgentCapabilities = {
  protocolVersion: number
  agentInfo: { name: string; title?: string; version?: string } | null
  loadSession: boolean
  /** Whether the agent takes the member's skills over the wire; decides what "extensible" can deliver. */
  skills: boolean
  resume: boolean
  promptCapabilities: { image: boolean; audio: boolean; embeddedContext: boolean }
  mcpCapabilities: { http: boolean; sse: boolean }
  modes: { id: string; name: string; description?: string }[]
  models: { id: string; name: string }[]
}

/** The agent descriptor kinds an org agent reaches the device as. Haystack pipelines are `managed-acp`. */
export const orgAgentTypes = customAgentTypes

export type OrgAgentType = (typeof orgAgentTypes)[number]

/** An org agent as a member's app sees it, in the existing agent descriptor vocabulary. */
export type MemberOrgAgent = {
  id: string
  name: string
  description: string | null
  icon: string | null
  url: string
  category: OrgAgentCategory
  capabilities: OrgAgentCapabilities | null
  type: OrgAgentType
}
