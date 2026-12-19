/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Globe, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { DetailDivider, DetailPanel, DetailSectionTitle } from '@/components/detail-panel'
import { IconTile } from '@/components/settings/icon-tile'
import { Button } from '@/components/ui/button'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { Switch } from '@/components/ui/switch'
import { McpField } from './mcp-field'
import { useThunderboltMcpRemoteState } from './use-thunderbolt-mcp-remote-state'

/** Shortens a long NodeId to its first 10 and last 8 characters around an ellipsis. */
const truncateMiddle = (id: string) => (id.length > 20 ? `${id.slice(0, 10)}…${id.slice(-8)}` : id)

type ThunderboltMcpRemoteDetailProps = {
  onClose: () => void
}

/**
 * Slide-in panel for remote Thunderbolt MCP access: the on/off switch, the ticket and command an AI tool on another
 * computer connects with, the approved devices, and a way to reset the key.
 */
export const ThunderboltMcpRemoteDetail = ({ onClose }: ThunderboltMcpRemoteDetailProps) => {
  const { t } = useLingui()
  const {
    enabled,
    hasSecret,
    ticket,
    command,
    configSnippet,
    approvedNodes,
    statusText,
    setEnabled,
    revoke,
    resetKey,
  } = useThunderboltMcpRemoteState()
  const [confirmingReset, setConfirmingReset] = useState(false)

  return (
    <DetailPanel
      icon={
        <IconTile>
          <Globe className="size-5 text-muted-foreground" aria-hidden="true" />
        </IconTile>
      }
      title={t`Thunderbolt MCP (remote)`}
      subtitle={statusText}
      onClose={onClose}
    >
      <div className="flex shrink-0 flex-col gap-2">
        <DetailSectionTitle>
          <Trans>About</Trans>
        </DetailSectionTitle>
        <p className="text-base leading-snug text-foreground">
          <Trans>
            Let AI tools on any computer read your chats, projects, tasks, skills and memory, read-only, after you
            approve them. It works only while Thunderbolt is open.
          </Trans>
        </p>
        <div className="flex items-center justify-between gap-4 pt-2">
          <span className="text-sm font-medium">
            <Trans>Enable remote access</Trans>
          </span>
          <Switch checked={enabled} onCheckedChange={setEnabled} aria-label={t`Enable remote Thunderbolt MCP access`} />
        </div>
      </div>

      {enabled && (
        <>
          <DetailDivider />
          <div className="grid grid-cols-1 gap-4">
            <DetailSectionTitle>
              <Trans>Connect</Trans>
            </DetailSectionTitle>
            {ticket && command && configSnippet ? (
              <>
                <McpField
                  id="thunderbolt-mcp-remote-ticket"
                  label={t`Ticket`}
                  value={ticket}
                  copyLabel={t`Copy ticket`}
                />
                <McpField
                  id="thunderbolt-mcp-remote-command"
                  label={t`Add it to Claude Code`}
                  value={command}
                  copyLabel={t`Copy command`}
                />
                <div className="grid grid-cols-1 gap-2">
                  <span className="text-sm font-medium">
                    <Trans>Client config</Trans>
                  </span>
                  <pre className="overflow-x-auto rounded-lg border bg-muted p-3 font-mono text-[length:var(--font-size-xs)]">
                    {configSnippet}
                  </pre>
                </div>
              </>
            ) : (
              <p className="text-sm text-muted-foreground">
                <Trans>Connecting to the relay…</Trans>
              </p>
            )}
          </div>
        </>
      )}

      <DetailDivider />

      <div className="grid grid-cols-1 gap-2">
        <DetailSectionTitle>
          <Trans>Approved devices</Trans>
        </DetailSectionTitle>
        {approvedNodes.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            <Trans>No devices yet. Thunderbolt asks you to approve each new one the first time it connects.</Trans>
          </p>
        ) : (
          <ul className="grid grid-cols-1 gap-2">
            {approvedNodes.map((nodeId) => (
              <li key={nodeId} className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate font-mono text-sm" title={nodeId}>
                  {truncateMiddle(nodeId)}
                </span>
                <Button variant="outline" size="sm" aria-label={t`Revoke ${nodeId}`} onClick={() => revoke(nodeId)}>
                  <Trans>Revoke</Trans>
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {hasSecret && (
        <>
          <DetailDivider />
          <Button variant="secondary" className="self-start" onClick={() => setConfirmingReset(true)}>
            <RefreshCw />
            <Trans>Reset key</Trans>
          </Button>
        </>
      )}

      <ConfirmActionDialog
        open={confirmingReset}
        title={t`Reset key?`}
        description={<Trans>Existing connection commands stop working. Approved devices stay approved.</Trans>}
        confirmLabel={t`Reset key`}
        onConfirm={() => {
          resetKey()
          setConfirmingReset(false)
        }}
        onCancel={() => setConfirmingReset(false)}
      />
    </DetailPanel>
  )
}
