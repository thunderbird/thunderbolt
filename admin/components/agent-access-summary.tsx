/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { Server } from 'lucide-react'
import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { IconTile } from '@/components/settings/icon-tile'
import type { GroupOrgAgentGrant, OrgAgentAccessSource } from '@shared/org-agents'
import type { OrgResourceOrigin } from '@shared/org-resources'
import { grantTargetLabel } from './grant-target-label'
import { InlineError } from './inline-error'
import { ListSkeleton } from './list-skeleton'
import { adminItemLink } from './use-resource-page-state'

/**
 * One agent row: a member's access and a group's grants both map to it. A group grant has no
 * sources. `built-in` is the app's own agent, which has its own panel on Agents.
 */
export type AgentAccessItem = {
  agent: { id: string; name: string; origin: OrgResourceOrigin | 'built-in' }
  sources?: OrgAgentAccessSource[]
}

type AgentAccessSummaryProps = {
  /** `undefined` until the read answers. */
  items: AgentAccessItem[] | undefined
  error: Error | null
  /** What shows once the read answers with no agents. */
  empty: ReactNode
}

/** A group grant as a summary row: every grant names an admin agent. */
export const grantToAccessItem = ({ agent }: GroupOrgAgentGrant): AgentAccessItem => ({
  agent: { ...agent, origin: 'admin' },
})

/** Fails loudly on an access source this switch does not know yet. */
const assertNever = (value: never): never => {
  throw new Error(`Unexpected access source: ${JSON.stringify(value)}`)
}

/** A React key that tells one access source from another in the list. */
const sourceKey = (source: OrgAgentAccessSource) => {
  switch (source.kind) {
    case 'everyone':
      return 'everyone'
    case 'local_group':
      return source.groupId
    case 'scim_group':
      return `${source.connectionId}:${source.scimGroupId}`
    default:
      return assertNever(source)
  }
}

/**
 * The agents a member may use or a group is granted, as cards. An admin agent's and the built-in
 * agent's names link to their panels on Agents; a deployment agent has no panel there.
 */
export const AgentAccessSummary = ({ items, error, empty }: AgentAccessSummaryProps) => {
  const { t } = useLingui()

  const sourceLabel = (source: OrgAgentAccessSource) => {
    if (source.kind === 'everyone') {
      return t`Everyone`
    }
    const name = grantTargetLabel(source, t`Unknown group`)
    return t`From ${name}`
  }

  const content = () => {
    if (items === undefined) {
      return error ? null : <ListSkeleton rows={2} variant="flat" />
    }
    if (items.length === 0) {
      return <p className="text-[length:var(--font-size-sm)] text-muted-foreground">{empty}</p>
    }
    return (
      <ul className="grid grid-cols-2 gap-2">
        {items.map(({ agent, sources = [] }) => (
          <li key={agent.id} className="flex min-w-0 flex-col gap-3 rounded-xl border p-3">
            <div className="flex min-w-0 items-center gap-2">
              <IconTile className="size-7">
                <Server className="size-4" aria-hidden="true" />
              </IconTile>
              <span className="min-w-0 break-words text-[length:var(--font-size-sm)] font-medium">
                {agent.origin !== 'deployment' ? (
                  <Link {...adminItemLink('/admin/agents', agent.id)} className="underline">
                    {agent.name}
                  </Link>
                ) : (
                  agent.name
                )}
              </span>
            </div>
            {sources.length > 0 && (
              <div className="flex flex-wrap gap-1">
                {sources.map((source) => (
                  <span
                    key={sourceKey(source)}
                    className="rounded-md bg-muted px-1.5 py-0.5 text-[length:var(--font-size-xs)] text-muted-foreground"
                  >
                    {sourceLabel(source)}
                  </span>
                ))}
              </div>
            )}
          </li>
        ))}
      </ul>
    )
  }

  return (
    <>
      <InlineError error={error} />
      {content()}
    </>
  )
}
