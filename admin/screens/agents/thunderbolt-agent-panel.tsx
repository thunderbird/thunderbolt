/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Plural, Trans, useLingui } from '@lingui/react/macro'
import { AppLogo } from '@/components/app-logo'
import { DetailPanel } from '@/components/detail-panel'
import { AgentUsageSummary } from '@/components/settings/agents/agent-usage-summary'
import { IconTile } from '@/components/settings/icon-tile'
import { builtInAgent } from '@/defaults/agents'
import { useAppName } from '@/lib/branding-selectors'
import { useThunderboltAgentPanelState } from './use-thunderbolt-agent-panel-state'
import { adminPaths } from '../../admin-paths'

/** The built-in agent: open to everyone, using the org's skills, connections and models. */
export const ThunderboltAgentPanel = ({ onClose }: { onClose: () => void }) => {
  const { t } = useLingui()
  const appName = useAppName()
  const { skillCount, mcpServerCount, modelCount } = useThunderboltAgentPanelState()
  return (
    <DetailPanel
      title={builtInAgent.name}
      subtitle={t`Built-in · Everyone`}
      onClose={onClose}
      icon={
        <IconTile>
          <AppLogo className="size-5.5 text-muted-foreground" aria-hidden="true" />
        </IconTile>
      }
    >
      <AgentUsageSummary
        about={
          <Trans>
            {appName} is the agent built into the app. Everyone in your organization can use it with the skills,
            connections, and models enabled by your organization.
          </Trans>
        }
        resources={[
          {
            label: t`Skills`,
            summary:
              skillCount === undefined ? (
                <Trans>Manage skills</Trans>
              ) : (
                <Plural value={skillCount} one="# skill" other="# skills" />
              ),
            to: adminPaths.skills,
          },
          {
            label: t`Connections`,
            summary:
              mcpServerCount === undefined ? (
                <Trans>Manage connections</Trans>
              ) : (
                <Plural value={mcpServerCount} one="# MCP server" other="# MCP servers" />
              ),
            to: adminPaths.connections,
          },
          {
            label: t`Models`,
            summary:
              modelCount === undefined ? (
                <Trans>Manage models</Trans>
              ) : (
                <Plural value={modelCount} one="# model" other="# models" />
              ),
            to: adminPaths.models,
          },
        ]}
      />
    </DetailPanel>
  )
}
