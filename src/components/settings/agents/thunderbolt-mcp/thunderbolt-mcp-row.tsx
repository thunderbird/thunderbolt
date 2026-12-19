/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Plug } from 'lucide-react'
import { useLingui } from '@lingui/react/macro'
import { Switch } from '@/components/ui/switch'
import { AgentListRow } from '../agent-list-row'
import { type McpServerApi, useThunderboltMcpState } from './use-thunderbolt-mcp-state'

type ThunderboltMcpRowProps = {
  /** Whether the MCP detail panel is open, brightening the row like the agent rows. */
  isSelected?: boolean
  /** Row click: toggles the detail panel. */
  onOpen: () => void
  /** Flipping the switch on: shows the detail panel (never closes it). */
  onShowPanel: () => void
  api?: McpServerApi
}

/** List row for the local Thunderbolt MCP server; the subtitle shows whether it is running and the switch turns it on or off. */
export const ThunderboltMcpRow = ({ isSelected, onOpen, onShowPanel, api }: ThunderboltMcpRowProps) => {
  const { t } = useLingui()
  const { status, statusText, isPending, setEnabled } = useThunderboltMcpState(api)
  const handleCheckedChange = (checked: boolean) => {
    setEnabled(checked)
    if (checked) {
      onShowPanel()
    }
  }

  return (
    <AgentListRow
      testId="agent-row-thunderbolt-mcp"
      isSelected={isSelected}
      onOpen={onOpen}
      ariaLabel={t`Open Thunderbolt MCP`}
      icon={<Plug className="size-5 text-muted-foreground" aria-hidden="true" />}
      title={t`Thunderbolt MCP`}
      subtitle={statusText}
      trailing={
        <Switch
          checked={status?.enabled ?? false}
          disabled={!status || isPending}
          onCheckedChange={handleCheckedChange}
          className="cursor-pointer"
          aria-label={t`Enable Thunderbolt MCP server`}
        />
      }
    />
  )
}
