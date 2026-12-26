/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Globe } from 'lucide-react'
import { useLingui } from '@lingui/react/macro'
import { Switch } from '@/components/ui/switch'
import { AgentListRow } from '../agent-list-row'
import { useThunderboltMcpRemoteState } from './use-thunderbolt-mcp-remote-state'

type ThunderboltMcpRemoteRowProps = {
  /** Whether the remote MCP detail panel is open, brightening the row like the agent rows. */
  isSelected?: boolean
  /** Row click: toggles the detail panel. */
  onOpen: () => void
  /** Flipping the switch on: shows the detail panel (never closes it). */
  onShowPanel: () => void
}

/** List row for remote Thunderbolt MCP access; the subtitle shows its status and the switch turns it on or off. */
export const ThunderboltMcpRemoteRow = ({ isSelected, onOpen, onShowPanel }: ThunderboltMcpRemoteRowProps) => {
  const { t } = useLingui()
  const { enabled, statusText, setEnabled } = useThunderboltMcpRemoteState()
  const handleCheckedChange = (checked: boolean) => {
    setEnabled(checked)
    if (checked) {
      onShowPanel()
    }
  }

  return (
    <AgentListRow
      testId="agent-row-thunderbolt-mcp-remote"
      isSelected={isSelected}
      onOpen={onOpen}
      ariaLabel={t`Open Thunderbolt MCP (remote)`}
      icon={<Globe className="size-5 text-muted-foreground" aria-hidden="true" />}
      title={t`Thunderbolt MCP (remote)`}
      subtitle={statusText}
      trailing={
        <Switch
          checked={enabled}
          onCheckedChange={handleCheckedChange}
          className="cursor-pointer"
          aria-label={t`Enable remote Thunderbolt MCP access`}
        />
      }
    />
  )
}
