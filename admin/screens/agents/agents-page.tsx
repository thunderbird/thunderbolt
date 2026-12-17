/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Plus, Server } from 'lucide-react'
import { AgentListRow } from '@/components/settings/agents/agent-list-row'
import { SettingsNoResults } from '@/components/settings/settings-empty-state'
import { SettingsSectionLabel } from '@/components/settings/settings-list'
import { AppLogo } from '@/components/app-logo'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { useFormatters } from '@/i18n/use-formatters'
import { cn } from '@/lib/utils'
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
import { orgAgentCategoryLabels } from './org-agent-category-labels'
import { ThunderboltAgentPanel } from './thunderbolt-agent-panel'
import { useAgentsPageState } from './use-agents-page-state'

/** The agents members may use: the built-in one while the org allows it, and the ACP agents registered for groups. */
export const AgentsPage = () => {
  const { t, i18n } = useLingui()
  const formatters = useFormatters()
  const {
    page,
    agents,
    matches,
    searchText,
    setSearch,
    selected,
    arePoliciesLoaded,
    showsBuiltIn,
    removingName,
    remove,
  } = useAgentsPageState()
  const isBuiltInOpen = page.selectedId === builtInAgent.id && showsBuiltIn
  const hasNoAgents = !searchText && agents.isSuccess && arePoliciesLoaded && agents.data.length === 0 && !showsBuiltIn
  const isOpen = page.selectedId === 'new' || selected !== undefined

  const subtitle = (agent: AdminOrgAgent) => {
    const names = agent.grants.map((grant) => grantTargetLabel(grant.target, t`Unknown group`))
    const access = names.length > 0 ? formatters.list(names) : t`No groups assigned`
    const category = i18n._(orgAgentCategoryLabels[agent.category])
    return t`${access} · ${category}`
  }

  const orgRows = matches.map((agent) => (
    <AgentListRow
      key={agent.id}
      icon={<Server className="size-5 text-muted-foreground" />}
      title={agent.name}
      subtitle={subtitle(agent)}
      isSelected={page.selectedId === agent.id}
      isDimmed={!agent.enabled}
      ariaLabel={agent.name}
      contextMenu={{ onEdit: () => page.requestSelect(agent.id), onRemove: () => page.patch({ removeId: agent.id }) }}
      onOpen={() => page.requestSelect(page.selectedId === agent.id ? null : agent.id)}
    />
  ))

  return (
    <>
      {/* Only the search and create actions hide: the policy button must stay reachable. */}
      <AdminPage
        title={t`Agents`}
        actionsClassName="gap-1"
        search={hasNoAgents ? undefined : { placeholder: t`Search agents`, onSearch: setSearch }}
        action={
          <>
            <AgentPolicy />
            {!hasNoAgents && <PageCreateAction label={t`Register Agent`} onClick={() => page.requestSelect('new')} />}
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
        <div data-testid="agent-list" className={cn('flex flex-col', showsBuiltIn ? 'gap-6' : 'gap-4')}>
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
          {showsBuiltIn && matches.length > 0 ? (
            <section className="flex flex-col gap-2">
              <SettingsSectionLabel>
                <Trans>Organization agents</Trans>
              </SettingsSectionLabel>
              <div className="flex flex-col gap-4">{orgRows}</div>
            </section>
          ) : (
            orgRows
          )}
        </div>
        {searchText && matches.length === 0 && !showsBuiltIn && (
          <SettingsNoResults>
            <Trans>No matching agents.</Trans>
          </SettingsNoResults>
        )}
        {hasNoAgents && (
          <EmptyState
            icon={Server}
            title={t`No agents yet`}
            action={
              <Button size="sm" variant="outline" onClick={() => page.requestSelect('new')}>
                <Plus />
                <Trans>Register your first agent</Trans>
              </Button>
            }
          />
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
