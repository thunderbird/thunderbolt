/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { AlertTriangle, Eye, EyeOff, Plug, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { DetailDivider, DetailPanel, DetailSectionTitle } from '@/components/detail-panel'
import { IconTile } from '@/components/settings/icon-tile'
import { Button } from '@/components/ui/button'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { Switch } from '@/components/ui/switch'
import { mcpUrl } from '@/mcp-server/constants'
import { McpField } from './mcp-field'
import { type McpServerApi, useThunderboltMcpState } from './use-thunderbolt-mcp-state'

const maskedToken = '•'.repeat(24)

const TokenField = ({ token }: { token: string }) => {
  const { t } = useLingui()
  const [revealed, setRevealed] = useState(false)

  return (
    <McpField
      id="thunderbolt-mcp-token"
      label={t`Token`}
      value={revealed ? token : maskedToken}
      copyValue={token}
      copyLabel={t`Copy token`}
      actions={
        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label={revealed ? t`Hide token` : t`Show token`}
          onClick={() => setRevealed((current) => !current)}
        >
          {revealed ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
        </Button>
      }
    />
  )
}

type ThunderboltMcpDetailProps = {
  onClose: () => void
  /** Test seam for the Tauri commands; production omits it. */
  api?: McpServerApi
}

/**
 * Slide-in panel for the local Thunderbolt MCP server: the on/off switch, the URL and bearer token that MCP clients
 * need, and a ready-made `claude mcp add` command.
 */
export const ThunderboltMcpDetail = ({ onClose, api }: ThunderboltMcpDetailProps) => {
  const { t } = useLingui()
  const { status, statusText, hasError, actionFailed, isPending, setEnabled, regenerateToken } =
    useThunderboltMcpState(api)
  const [confirmingRegenerate, setConfirmingRegenerate] = useState(false)
  const token = status?.token ?? null
  const buildCommand = (bearer: string) =>
    `claude mcp add --transport http thunderbolt ${mcpUrl} --header "Authorization: Bearer ${bearer}"`

  return (
    <DetailPanel
      icon={
        <IconTile>
          <Plug className="size-5 text-muted-foreground" aria-hidden="true" />
        </IconTile>
      }
      title={t`Thunderbolt MCP`}
      subtitle={statusText}
      onClose={onClose}
    >
      <div className="flex shrink-0 flex-col gap-2">
        <DetailSectionTitle>
          <Trans>About</Trans>
        </DetailSectionTitle>
        <p className="text-base leading-snug text-foreground">
          <Trans>
            Let other apps on this computer, such as Claude Code, read your chats, projects, tasks, skills and memory
            through a local MCP server. Access is read-only and needs the token below.
          </Trans>
        </p>
        <div className="flex items-center justify-between gap-4 pt-2">
          <span className="text-sm font-medium">
            <Trans>Enable server</Trans>
          </span>
          <Switch
            checked={status?.enabled ?? false}
            disabled={!status || isPending}
            onCheckedChange={setEnabled}
            aria-label={t`Enable Thunderbolt MCP server`}
          />
        </div>
        {hasError && (
          <p className="flex items-start gap-2 text-[length:var(--font-size-sm)] text-destructive">
            <AlertTriangle className="size-4 mt-0.5 shrink-0" aria-hidden="true" />
            {statusText}
          </p>
        )}
        {actionFailed && (
          <p role="alert" className="flex items-start gap-2 text-[length:var(--font-size-sm)] text-destructive">
            <AlertTriangle className="size-4 mt-0.5 shrink-0" aria-hidden="true" />
            <Trans>Couldn't update the Thunderbolt MCP server. Try again.</Trans>
          </p>
        )}
      </div>

      {token && (
        <>
          <DetailDivider />

          <div className="grid grid-cols-1 gap-4">
            <DetailSectionTitle>
              <Trans>Connect</Trans>
            </DetailSectionTitle>
            <McpField id="thunderbolt-mcp-url" label={t`Server URL`} value={mcpUrl} copyLabel={t`Copy server URL`} />
            <div className="grid grid-cols-1 gap-2">
              <TokenField key={token} token={token} />
              <Button
                variant="secondary"
                className="self-start"
                disabled={isPending}
                onClick={() => setConfirmingRegenerate(true)}
              >
                <RefreshCw />
                <Trans>Regenerate token</Trans>
              </Button>
            </div>
            <McpField
              id="thunderbolt-mcp-command"
              label={t`Add it to Claude Code`}
              value={buildCommand(maskedToken)}
              copyValue={buildCommand(token)}
              copyLabel={t`Copy command`}
            />
          </div>
        </>
      )}

      <ConfirmActionDialog
        open={confirmingRegenerate}
        title={t`Regenerate token?`}
        description={<Trans>Clients using the old token stop working until you update them.</Trans>}
        confirmLabel={t`Regenerate`}
        isPending={isPending}
        onConfirm={() => regenerateToken({ onSettled: () => setConfirmingRegenerate(false) })}
        onCancel={() => setConfirmingRegenerate(false)}
      />
    </DetailPanel>
  )
}
