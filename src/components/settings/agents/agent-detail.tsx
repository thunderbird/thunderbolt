/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { canManageAgent } from './agent-permissions'
import { useAppName } from '@/lib/branding-selectors'
import { Plural, Trans, useLingui } from '@lingui/react/macro'
import { toCompilableQuery } from '@powersync/drizzle-driver'
import { useQuery } from '@powersync/tanstack-react-query'
import { Loader2, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router'

import { testAcpConnection as defaultTestAcpConnection } from '@/acp'
import type { AcpConnectionTestFailure } from '@/acp/connection-test'
import { useFormatters } from '@/i18n/use-formatters'
import { iconForAgent } from '@/components/agent-icon'
import { DetailDivider, DetailPanel, DetailSectionTitle } from '@/components/detail-panel'
import { IconTile } from '@/components/settings/icon-tile'
import { EditableField, FieldLabel } from '@/components/settings/agents/editable-field'
import { inferTransport, validateAgentUrl } from '@/components/settings/agents/validate-agent-url'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { DetailActionsMenu } from '@/components/settings/detail-actions-menu'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { Switch } from '@/components/ui/switch'
import { useDatabase } from '@/contexts'
import { getAllMcpServers } from '@/dal'
import type { UpdateAgentPatch } from '@/dal/agents'
import { isAdminOrgAgent, isDeploymentOrgAgent } from '@/dal/org-agents'
import { cn } from '@/lib/utils'
import { useLibrarySkills } from '@/skills/use-skills'
import { isGoogleMcpServerId } from '@/integrations/google-mcp/services'
import type { Agent } from '@/types/acp'
import { acpEndpointLabel, agentProvenanceLine } from './agent-provenance'
import { acpConnectionTestFailureMessages } from './acp-connection-test-copy'
import type { TestAcpConnectionFn } from './add-custom-agent-form'

/** On-demand probe result: the panel never polls on open — Status starts at
 *  `idle` and reflects the last explicit "Test connection" run. `failure` holds
 *  why the probe failed (absent when reachable). */
type TestState = 'idle' | 'testing' | { isReachable: boolean; testedAt: string; failure?: AcpConnectionTestFailure }

type AgentDetailProps = {
  initialAction?: 'edit' | 'remove'
  agent: Agent
  /** Custom agents can be managed locally or by their signed-in owner. */
  currentUserId: string | null
  onClose: () => void
  /** Called after a custom agent is removed so the parent closes the panel. */
  onRemoved: () => void
  /** Persist a patch to the custom agent (name / endpoint / description /
   *  enabled). Only invoked for editable agents. */
  onUpdate: (patch: UpdateAgentPatch) => Promise<void>
  /** Soft-delete the custom agent. */
  onDelete: () => Promise<void>
  /** Injectable probe for the on-demand Test (tests stub it). Typed by the
   *  narrow shape this panel consumes, so test fakes need no casts. */
  testAcpConnection?: TestAcpConnectionFn
}

/** The three presentation flavors an agent can take in this panel. */
type AgentFlavor = 'built-in' | 'system' | 'custom'

const agentFlavor = (agent: Agent): AgentFlavor => {
  if (agent.type === 'built-in') {
    return 'built-in'
  }
  return agent.isSystem === 1 ? 'system' : 'custom'
}

/**
 * Slide-in detail panel for a single agent, one shared anatomy for all three
 * flavors (built-in / system / custom): identity header with provenance
 * subtitle, scrollable body sections separated by hairline dividers (same
 * transparent-on-surface idiom as the skills detail), and management tucked
 * into the ⋯ menu. Built-in and system agents are read-only; customs edit
 * name / endpoint / description inline and can be removed.
 */
export const AgentDetail = ({
  agent,
  initialAction,
  currentUserId,
  onClose,
  onRemoved,
  onUpdate,
  onDelete,
  testAcpConnection = defaultTestAcpConnection,
}: AgentDetailProps) => {
  const { i18n } = useLingui()
  const appName = useAppName()
  const agentName = agent.name
  const Icon = iconForAgent(agent)
  const flavor = agentFlavor(agent)
  const isEditable = canManageAgent(agent, currentUserId)
  const [confirmOpen, setConfirmOpen] = useState(initialAction === 'remove' && isEditable)
  const [removeFailed, setRemoveFailed] = useState(false)

  const handleRemove = async () => {
    setRemoveFailed(false)
    try {
      await onDelete()
    } catch (error) {
      // Keep the confirm dialog open so the failure is visible and retryable.
      console.error('Failed to delete agent', error)
      setRemoveFailed(true)
      return
    }
    setConfirmOpen(false)
    onRemoved()
  }

  const managementMenu = isEditable && (
    <DetailActionsMenu>
      <DropdownMenuItem onClick={() => setConfirmOpen(true)} className="cursor-pointer">
        <Trash2 />
        <Trans>Delete agent</Trans>
      </DropdownMenuItem>
    </DetailActionsMenu>
  )

  return (
    <DetailPanel
      icon={
        <IconTile>
          {/* The logo reads slightly smaller than the lucide glyphs at equal
              box size, so it gets a half-step bump. */}
          <Icon
            className={cn('text-muted-foreground', agent.type === 'built-in' ? 'size-5.5' : 'size-5')}
            aria-hidden="true"
          />
        </IconTile>
      }
      title={agent.name}
      subtitle={agentProvenanceLine(i18n, agent)}
      actions={managementMenu}
      onClose={onClose}
    >
      {flavor === 'built-in' && <BuiltInBody />}
      {flavor === 'system' && <SystemBody agent={agent} />}
      {flavor === 'custom' && (
        <CustomBody agent={agent} isEditable={isEditable} onUpdate={onUpdate} testAcpConnection={testAcpConnection} />
      )}

      <AlertDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          setConfirmOpen(open)
          if (!open) {
            setRemoveFailed(false)
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <Trans>Delete {agentName}?</Trans>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <Trans>This removes the connection from {appName} only. Nothing on the remote server is changed.</Trans>
            </AlertDialogDescription>
          </AlertDialogHeader>
          {removeFailed && (
            <p role="alert" className="text-sm text-destructive">
              <Trans>Couldn't delete the agent. Please try again.</Trans>
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>
              <Trans>Cancel</Trans>
            </AlertDialogCancel>
            <Button variant="destructive" onClick={() => void handleRemove()}>
              <Trans>Delete agent</Trans>
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </DetailPanel>
  )
}

/** Read-only info view for the built-in Thunderbolt agent: what it is, plus
 *  live links into the Library surfaces it draws on. */
const BuiltInBody = () => {
  const { t } = useLingui()
  const appName = useAppName()
  const db = useDatabase()
  const { skills } = useLibrarySkills()
  const enabledSkills = skills.filter((s) => s.enabled === 1).length
  const { data: allMcpServers = [] } = useQuery({
    queryKey: ['mcp-servers'],
    query: toCompilableQuery(getAllMcpServers(db)),
  })
  // Google's built-in servers count as the Google connection, not as the user's MCP servers.
  const mcpServers = allMcpServers.filter((server) => !isGoogleMcpServerId(server.id))

  return (
    <>
      <div className="flex shrink-0 flex-col gap-2">
        <DetailSectionTitle>
          <Trans>About</Trans>
        </DetailSectionTitle>
        <p className="text-base leading-snug text-foreground">
          <Trans>
            {appName} is the agent built into the app — always here, no setup needed. It draws on everything you have
            enabled in your library (skills, connections, and MCP servers) to help with whatever you are working on.
          </Trans>
        </p>
      </div>

      <DetailDivider />

      <div className="flex flex-col gap-4">
        <DetailSectionTitle>
          <Trans>What it uses</Trans>
        </DetailSectionTitle>
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1">
            <FieldLabel>{t`Skills`}</FieldLabel>
            <Link
              to="/settings/skills"
              className="w-fit text-base text-primary underline underline-offset-4 transition-colors hover:text-foreground"
            >
              <Plural value={enabledSkills} one="# skill" other="# skills" />
            </Link>
          </div>
          <div className="flex flex-col gap-1">
            <FieldLabel>{t`MCP servers`}</FieldLabel>
            <Link
              to="/settings/connections"
              className="w-fit text-base text-primary underline underline-offset-4 transition-colors hover:text-foreground"
            >
              <Plural value={mcpServers.length} one="# MCP server" other="# MCP servers" />
            </Link>
          </div>
          <div className="flex flex-col gap-1">
            <FieldLabel>{t`Connections`}</FieldLabel>
            <Link
              to="/settings/connections"
              className="w-fit text-base text-primary underline underline-offset-4 transition-colors hover:text-foreground"
            >
              <Trans>Manage connections</Trans>
            </Link>
          </div>
        </div>
      </div>
    </>
  )
}

/** Who manages a read-only agent. An admin can switch a deployment pipeline off, so it isn't "always available". */
const ManagedByLine = ({ agent }: { agent: Agent }) => {
  if (isAdminOrgAgent(agent)) {
    return <Trans>Managed by your organization</Trans>
  }
  return isDeploymentOrgAgent(agent) ? (
    <Trans>Managed by your deployment</Trans>
  ) : (
    <Trans>Managed by your deployment — always available, no setup needed.</Trans>
  )
}

/** Read-only info view for a deployment-provided or organization agent. */
const SystemBody = ({ agent }: { agent: Agent }) => {
  const { i18n, t } = useLingui()

  return (
    <>
      {agent.description && (
        <>
          <div className="flex shrink-0 flex-col gap-2">
            <DetailSectionTitle>
              <Trans>About</Trans>
            </DetailSectionTitle>
            <p className="whitespace-pre-wrap text-base leading-snug text-foreground">{agent.description}</p>
          </div>
          <DetailDivider />
        </>
      )}
      <div className="flex flex-col gap-4">
        <DetailSectionTitle>
          <Trans>Connection</Trans>
        </DetailSectionTitle>
        <div className="flex flex-col gap-1">
          <FieldLabel>{t`Endpoint`}</FieldLabel>
          <p className="truncate text-base text-foreground">
            {agent.type === 'managed-http' || isAdminOrgAgent(agent)
              ? t`Your deployment's server`
              : acpEndpointLabel(i18n, agent)}
          </p>
        </div>
        <p className="text-sm text-muted-foreground">
          <ManagedByLine agent={agent} />
        </p>
      </div>
    </>
  )
}

/** Management view for a user-connected custom agent: inline-editable
 *  configuration plus an on-demand connection test. */
const CustomBody = ({
  agent,
  isEditable,
  onUpdate,
  testAcpConnection,
}: {
  agent: Agent
  isEditable: boolean
  onUpdate: AgentDetailProps['onUpdate']
  testAcpConnection: NonNullable<AgentDetailProps['testAcpConnection']>
}) => {
  const { i18n, t } = useLingui()
  const customAgentName = agent.name
  const [testResult, setTestResult] = useState<TestState>('idle')
  const [enabledError, setEnabledError] = useState<string | null>(null)
  const isWebSocket = agent.transport === 'websocket'

  const handleEnabledChange = async (next: boolean) => {
    setEnabledError(null)
    try {
      await onUpdate({ enabled: next ? 1 : 0 })
    } catch (error) {
      // The optimistic Switch reverts on the next render; say why.
      console.error('Failed to update agent enabled state', error)
      setEnabledError(t`Couldn't update. Please try again.`)
    }
  }

  const handleTest = async () => {
    if (!agent.url) {
      return
    }
    setTestResult('testing')
    const probe = await testAcpConnection({ url: agent.url })
    const testedAt = new Date().toISOString()
    setTestResult(
      probe.success ? { isReachable: true, testedAt } : { isReachable: false, testedAt, failure: probe.reason },
    )
  }

  return (
    <>
      <div className="flex flex-col gap-4">
        <DetailSectionTitle>
          <Trans>Configuration</Trans>
        </DetailSectionTitle>
        <EditableField
          id="agent-detail-name"
          label={t`Name`}
          value={agent.name}
          isEditable={isEditable}
          onSave={(name) => onUpdate({ name })}
        />
        <EditableField
          id="agent-detail-endpoint"
          label={t`Endpoint`}
          value={agent.url ?? ''}
          isEditable={isEditable}
          validate={(url) => {
            const validation = validateAgentUrl(url)
            return 'error' in validation ? i18n._(validation.error) : null
          }}
          onSave={(url) => {
            // Re-infer the transport (ws vs iroh) for the validated draft —
            // the same rule the add dialog applies. `validate` above already
            // rejected anything without a transport, so this cannot be null;
            // the guard exists for narrowing and fails loudly if the two
            // validators ever drift.
            const transport = inferTransport(url)
            if (transport === null) {
              throw new Error(`Endpoint URL has no supported transport: ${url}`)
            }
            return onUpdate({ url, transport })
          }}
          inputProps={{ autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false }}
        />
        <EditableField
          id="agent-detail-description"
          label={t`Description`}
          value={agent.description ?? ''}
          isEditable={isEditable}
          allowEmpty
          placeholder={t`Optional`}
          onSave={(description) => onUpdate({ description: description === '' ? null : description })}
        />
        {isEditable && (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex flex-col">
                <FieldLabel>{t`Enabled`}</FieldLabel>
                <p className="text-sm text-muted-foreground">
                  <Trans>Disabled agents stay out of the chat agent picker.</Trans>
                </p>
              </div>
              <Switch
                checked={agent.enabled === 1}
                onCheckedChange={(next) => void handleEnabledChange(next)}
                aria-label={agent.enabled === 1 ? t`Disable ${customAgentName}` : t`Enable ${customAgentName}`}
              />
            </div>
            {enabledError && (
              <p role="alert" className="text-sm text-destructive">
                {enabledError}
              </p>
            )}
          </div>
        )}
      </div>

      <DetailDivider />

      <div className="flex flex-col gap-3">
        <DetailSectionTitle>
          <Trans>Connection</Trans>
        </DetailSectionTitle>
        {isWebSocket ? (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-3">
              <TestStatus result={testResult} />
              <Button
                size="sm"
                variant="outline"
                onClick={() => void handleTest()}
                disabled={testResult === 'testing'}
                className="bg-card"
              >
                <Trans>Test connection</Trans>
              </Button>
            </div>
            {typeof testResult === 'object' && testResult.failure && (
              <p className="text-sm text-muted-foreground">
                {i18n._(acpConnectionTestFailureMessages[testResult.failure])}
              </p>
            )}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            <Trans>Peer-to-peer via iroh — the connection is verified when a chat starts.</Trans>
          </p>
        )}
      </div>
    </>
  )
}

/** The Status line's dot + label, derived from the last explicit test run. */
const TestStatus = ({ result }: { result: TestState }) => {
  const formatters = useFormatters()
  const relative = typeof result === 'object' ? formatters.relativeTime(result.testedAt) : ''
  if (result === 'testing') {
    return (
      <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
        <Trans>Testing…</Trans>
      </span>
    )
  }
  if (result === 'idle') {
    return (
      <span className="text-sm text-muted-foreground">
        <Trans>Not tested</Trans>
      </span>
    )
  }
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 text-sm font-medium',
        result.isReachable ? 'text-success' : 'text-destructive',
      )}
    >
      <span
        className={cn('inline-block size-2 rounded-full', result.isReachable ? 'bg-success' : 'bg-destructive')}
        aria-hidden="true"
      />
      {result.isReachable ? <Trans>Reachable {relative}</Trans> : <Trans>Unreachable {relative}</Trans>}
    </span>
  )
}
