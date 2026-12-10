/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Server } from 'lucide-react'
import { AgentListRow } from '@/components/settings/agents/agent-list-row'
import { SettingsNoResults } from '@/components/settings/settings-empty-state'
import { SettingsSectionLabel } from '@/components/settings/settings-list'
import { AppLogo } from '@/components/app-logo'
import { PageCreateAction } from '@/components/ui/page-create-action'
import { builtInAgent } from '@/defaults/agents'
import type { AdminOrgAgent } from '@shared/org-agents'
import { AdminPage } from '../../components/admin-page'
import { grantTargetLabel } from '../../components/grant-target-label'
import { InlineError } from '../../components/inline-error'
import { ListErrorState } from '../../components/list-error-state'
import { ListSkeleton } from '../../components/list-skeleton'
import { ResourcePageDialogs } from '../../components/resource-page-dialogs'
import { AgentEditor } from './agent-editor'
import { AgentPolicy } from './agent-policy'
import { ThunderboltAgentPanel } from './thunderbolt-agent-panel'
import { useAgentsPageState } from './use-agents-page-state'

/** The agents members may use: the built-in one while the org allows it, and the ACP agents registered for groups. */
export const AgentsPage = () => {
  const { t } = useLingui()
  const { page, agents, matches, searchText, setSearch, selected, showsBuiltIn, removingName, remove } =
    useAgentsPageState()
  const isBuiltInOpen = page.selectedId === builtInAgent.id && showsBuiltIn
  const isOpen = page.selectedId === 'new' || selected !== undefined

  const subtitle = (agent: AdminOrgAgent) => {
    const names = agent.grants.map((grant) => grantTargetLabel(grant.target, t`Unknown group`))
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
        action={
          <>
            <AgentPolicy />
            <PageCreateAction label={t`Register Agent`} onClick={() => page.requestSelect('new')} />
          </>
        }
        onClose={page.close}
        panel={
          isBuiltInOpen ? (
            <ThunderboltAgentPanel onClose={page.close} />
          ) : (
            isOpen && <AgentEditor key={page.selectedId} agent={selected} page={page} onClose={page.close} />
          )
        }
      >
        {agents.isPending && <ListSkeleton />}
        {agents.error && !agents.data ? (
          <ListErrorState error={agents.error} onRetry={() => void agents.refetch()} />
        ) : (
          <InlineError error={agents.error} />
        )}
        <div data-testid="agent-list" className="flex flex-col">
          {showsBuiltIn && (
            <AgentListRow
              icon={<AppLogo className="size-5" />}
              title={builtInAgent.name}
              subtitle={t`Built-in · Everyone`}
              isSelected={isBuiltInOpen}
              ariaLabel={builtInAgent.name}
              onOpen={() => page.requestSelect(isBuiltInOpen ? null : builtInAgent.id)}
            />
          )}
          {matches.length > 0 && (
            <SettingsSectionLabel className="mt-4">
              <Trans>Organization agents</Trans>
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
        {searchText && matches.length === 0 && !showsBuiltIn && (
          <SettingsNoResults>
            <Trans>No matching agents.</Trans>
          </SettingsNoResults>
        )}
        {!searchText && agents.isSuccess && agents.data.length === 0 && !showsBuiltIn && (
          <p className="text-muted-foreground">
            <Trans>No agents registered yet.</Trans>
          </p>
        )}
      </AdminPage>
      <ResourcePageDialogs
        page={page}
        remove={{
          title: removingName ? t`Remove ${removingName}?` : t`Remove this agent?`,
          description: t`Members of its groups lose access to it. Its group grants are kept, unused.`,
          confirmLabel: t`Remove agent`,
          onConfirm: remove,
        }}
      />
    </>
  )
}
