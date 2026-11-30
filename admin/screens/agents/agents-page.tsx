/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Server } from 'lucide-react'
import { AgentListRow } from '@/components/settings/agents/agent-list-row'
import { SettingsNoResults } from '@/components/settings/settings-empty-state'
import { SettingsSectionLabel } from '@/components/settings/settings-list'
import { PageCreateAction } from '@/components/ui/page-create-action'
import type { AdminOrgAgent } from '@shared/org-agents'
import { AdminPage } from '../../components/admin-page'
import { InlineError } from '../../components/inline-error'
import { ListSkeleton } from '../../components/list-skeleton'
import { ResourcePageDialogs } from '../../components/resource-page-dialogs'
import { AgentEditor } from './agent-editor'
import { useAgentsPageState } from './use-agents-page-state'

/** The agents members may use: the ACP agents the org registers for its groups. */
export const AgentsPage = () => {
  const { t } = useLingui()
  const { page, agents, matches, query, setSearch, selected, removingName, remove } = useAgentsPageState()
  const isOpen = page.selectedId === 'new' || selected !== undefined

  const subtitle = (agent: AdminOrgAgent) => {
    const names = agent.grants.map(({ target }) =>
      target.kind === 'local_group' ? target.name : (target.displayName ?? t`Unknown group`),
    )
    const access = names.length > 0 ? names.join(', ') : t`No groups assigned`
    const category = agent.category === 'sealed' ? t`Sealed` : t`Extensible`
    return t`${access} · ${category}`
  }

  return (
    <>
      {/* Never `isEmpty`: it drops the header actions, and the create action must stay. */}
      <AdminPage
        title={t`Agents`}
        actionsClassName="gap-1"
        search={{ placeholder: t`Search agents`, onSearch: setSearch }}
        action={<PageCreateAction label={t`Register agent`} onClick={() => page.requestSelect('new')} />}
        onClose={page.close}
        panel={isOpen && <AgentEditor key={page.selectedId} agent={selected} page={page} onClose={page.close} />}
      >
        {agents.isPending && <ListSkeleton />}
        <InlineError error={agents.error} />
        <div data-testid="agent-list" className="flex flex-col">
          {matches.length > 0 && (
            <SettingsSectionLabel className="mt-4">
              <Trans>Custom agents</Trans>
            </SettingsSectionLabel>
          )}
          {matches.map((agent) => (
            <AgentListRow
              key={agent.id}
              icon={<Server className="size-5 text-muted-foreground" />}
              title={agent.name}
              subtitle={subtitle(agent)}
              isSelected={page.selectedId === agent.id}
              isDimmed={!agent.enabled}
              ariaLabel={agent.name}
              onOpen={() => page.requestSelect(page.selectedId === agent.id ? null : agent.id)}
            />
          ))}
        </div>
        {query && matches.length === 0 && (
          <SettingsNoResults>
            <Trans>No matching agents.</Trans>
          </SettingsNoResults>
        )}
        {!query && agents.isSuccess && agents.data.length === 0 && (
          <p className="text-muted-foreground">
            <Trans>No agents registered yet.</Trans>
          </p>
        )}
      </AdminPage>
      <ResourcePageDialogs
        page={page}
        remove={{
          title: removingName ? t`Remove ${removingName}?` : t`Remove this agent?`,
          description: t`Its members lose access to it. Its group grants are kept, unused.`,
          confirmLabel: t`Remove agent`,
          onConfirm: remove,
        }}
      />
    </>
  )
}
