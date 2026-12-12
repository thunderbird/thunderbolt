/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import { Check, LockKeyhole, X } from 'lucide-react'
import type { ComponentProps, KeyboardEvent, ReactNode } from 'react'

import { IrohPairingPanel } from '@/components/settings/iroh-pairing-panel'
import { Button } from '@/components/ui/button'
import { BackButton } from '@/components/ui/back-button'
import { FormFooter } from '@/components/ui/form-footer'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { LabelTooltip } from '@/components/ui/label-tooltip'
import { ResponsiveModalCancel } from '@/components/ui/responsive-modal'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { StatusCard } from '@/components/ui/status-card'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { useAutofocusOnMount } from '@/hooks/use-autofocus-on-mount'
import type { UseAddServerFormResult } from '@/hooks/use-add-server-form'
import type { TestConnectionResult } from '@/lib/mcp-auth/auth-decision'
import type { MCPTransportType } from '@/lib/mcp-transport'
import type { validateMcpServerUrl } from '@/lib/mcp-url-validation'

/** Add-form mode: a single guided server form, or a raw JSON config paste. */
export type AddServerMode = 'simple' | 'advanced'

/** Mode toggle items match the Input fields' rounding (same treatment as the
 *  preferences ThemeToggleGroup). */
const modeToggleItemClass =
  'first:rounded-l-lg last:rounded-r-lg data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=off]:bg-transparent data-[state=off]:text-muted-foreground dark:data-[state=on]:bg-accent'

type StatusTone = 'success' | 'warning' | 'destructive'

/**
 * Tone → icon color. The box itself stays a neutral card — a wash of
 * green/red reads as shouty, so the tone is carried by the icon alone.
 * Tailwind v4's JIT scanner only sees static class names, so the tone must
 * NEVER be interpolated into a class string — look the literals up here.
 */
const toneIconClasses: Record<StatusTone, string> = {
  success: 'text-success',
  warning: 'text-warning',
  destructive: 'text-destructive',
}

/** A status box (toned icon + bold title row) used by the form's result panels. */
const ResultStatusCard = ({
  tone,
  icon,
  title,
  children,
}: {
  tone: StatusTone
  icon: ReactNode
  title: string
  children?: ReactNode
}) => (
  <StatusCard icon={<span className={toneIconClasses[tone]}>{icon}</span>} title={title}>
    {children}
  </StatusCard>
)

/**
 * The non-success test-result panels are pure data — each maps a result `kind`
 * to its tone, icon, title, and body copy. `success` is rendered separately
 * because it carries a tools list as the panel's children.
 */
const testResultPanels: Record<
  Exclude<TestConnectionResult['kind'], 'success'>,
  { tone: StatusTone; icon: ReactNode; title: MessageDescriptor; body: MessageDescriptor }
> = {
  'needs-oauth': {
    tone: 'warning',
    icon: <LockKeyhole className="h-4 w-4" />,
    title: msg`Authorization required`,
    body: msg`This server uses OAuth. Add it and authorize to connect.`,
  },
  'needs-token': {
    tone: 'warning',
    icon: <LockKeyhole className="h-4 w-4" />,
    title: msg`Access token required`,
    body: msg`This server needs a personal access token or API key. Paste it in the Credential field above, then test again.`,
  },
  'token-rejected': {
    tone: 'destructive',
    icon: <X className="h-4 w-4" />,
    title: msg`Token rejected`,
    body: msg`The server rejected the credential. Check your bearer token or API key.`,
  },
  error: {
    tone: 'destructive',
    icon: <X className="h-4 w-4" />,
    title: msg`Connection failed`,
    body: msg`Could not connect to the MCP server. Please check the URL and try again.`,
  },
}

/**
 * The Add/Edit MCP server form, hosted inside the Connections detail aside
 * (the `DetailPanel` shell provides the title + close). All state and handlers
 * live in the page (`ConnectionsPage`) — this component is the ported dialog
 * body from the old MCP Servers page, extended with the stored-credential
 * affordances (masked bearer placeholder + "Clear saved credential"). JSON import, Add & Authorize
 * and the iroh pairing panel render only when their props are passed.
 */
export const McpServerForm = ({
  form,
  mode = 'simple',
  onModeChange,
  jsonText = '',
  onJsonTextChange,
  errorPanel,
  appNodeId,
  allowJsonImport = true,
  urlTooltip,
  transportHint,
  hideTokenField = false,
  urlValidation,
  isUrlReady,
  isSaveReady,
  isEditProbeWaived,
  isAddAuthorizePending,
  isSavePending,
  isImportPending,
  onCancel,
  onBack,
  onAddServer,
  onUpdateServer,
  onImportConfig,
  onAddAndAuthorize,
  onUrlKeyDown,
}: {
  form: UseAddServerFormResult
  mode?: AddServerMode
  onModeChange?: (mode: AddServerMode) => void
  jsonText?: string
  onJsonTextChange?: (value: string) => void
  /** The single form-scoped error (import / save / authorization), pre-labeled. */
  errorPanel: { title: string; body: string } | null
  appNodeId?: ComponentProps<typeof IrohPairingPanel>['appNodeId']
  /** Offer the Advanced (JSON) import mode. */
  allowJsonImport?: boolean
  /** Under the URL field. Defaults to the iroh ticket hint. */
  urlTooltip?: ReactNode
  /** Under the Transport select. */
  transportHint?: ReactNode
  /** Hide the credential field, for a server that may not take one. */
  hideTokenField?: boolean
  urlValidation: ReturnType<typeof validateMcpServerUrl> | null
  isUrlReady: boolean
  isSaveReady: boolean
  /** True when the edit can save without a fresh successful probe. */
  isEditProbeWaived: boolean
  isAddAuthorizePending?: boolean
  isSavePending: boolean
  isImportPending?: boolean
  onBack?: () => void
  onCancel: () => void
  onAddServer: () => void
  onUpdateServer: () => void
  onImportConfig?: () => void
  onAddAndAuthorize?: () => void
  onUrlKeyDown: (e: KeyboardEvent) => void
}) => {
  const { i18n, t } = useLingui()
  const {
    name: newServerName,
    url: newServerUrl,
    transport: newServerTransport,
    isIroh,
    token: newServerToken,
    testResult,
    isTestingConnection,
    serverCapabilities,
    testConnection,
    handleUrlBlur,
  } = form

  // Adding a server — land ready to type its name. Edits keep focus free so
  // the user can go straight to the field they came to change.
  const nameInputRef = useAutofocusOnMount<HTMLInputElement>(!form.editingServerId)

  const failurePanel =
    testResult.kind !== 'success' && testResult.kind !== 'idle' ? testResultPanels[testResult.kind] : null

  /** The footer's primary action, by precedence: Save Changes (editing),
   *  Import Servers (advanced add), Add & Authorize (URL classified as OAuth),
   *  else plain Add. */
  const renderPrimaryAction = () => {
    if (form.editingServerId) {
      return (
        <Button
          onClick={onUpdateServer}
          isLoading={isSavePending}
          loadingLabel={t`Saving…`}
          // A fresh successful probe is required only when the edit touches
          // the connection and no waiver applies (see `isEditProbeWaived`):
          // iroh has no probe, and metadata-only / bearer-clear / empty-token
          // OAuth edits keep the existing credential valid.
          disabled={!isSaveReady || (!isEditProbeWaived && testResult.kind !== 'success')}
        >
          <Trans>Save Changes</Trans>
        </Button>
      )
    }
    if (mode === 'advanced' && onImportConfig) {
      return (
        <Button
          onClick={onImportConfig}
          isLoading={isImportPending}
          loadingLabel={t`Importing…`}
          disabled={!jsonText.trim()}
        >
          <Trans>Import Servers</Trans>
        </Button>
      )
    }
    if (!isIroh && testResult.kind === 'needs-oauth' && onAddAndAuthorize) {
      return (
        <Button
          onClick={onAddAndAuthorize}
          isLoading={isAddAuthorizePending}
          loadingLabel={t`Authorizing…`}
          disabled={!isUrlReady}
        >
          <LockKeyhole className="h-3.5 w-3.5 mr-1.5" />
          <Trans>Add &amp; Authorize</Trans>
        </Button>
      )
    }
    return (
      <Button
        onClick={onAddServer}
        isLoading={isSavePending}
        loadingLabel={t`Adding…`}
        disabled={!isSaveReady || (!isIroh && testResult.kind !== 'success')}
      >
        <Trans>Add Server</Trans>
      </Button>
    )
  }

  return (
    <div className="flex flex-1 flex-col">
      {/* Advanced (JSON) is bulk-import only — irrelevant when editing a single server. */}
      {!form.editingServerId && allowJsonImport && onModeChange && (
        <ToggleGroup
          type="single"
          variant="outline"
          value={mode}
          onValueChange={(value) => {
            if (value !== 'simple' && value !== 'advanced') {
              return
            }
            onModeChange(value)
          }}
          className="w-full flex-shrink-0 rounded-lg"
        >
          <ToggleGroupItem value="simple" className={modeToggleItemClass}>
            <Trans>Simple</Trans>
          </ToggleGroupItem>
          <ToggleGroupItem value="advanced" className={modeToggleItemClass}>
            <Trans>Advanced (JSON)</Trans>
          </ToggleGroupItem>
        </ToggleGroup>
      )}

      <div className="flex-1">
        {mode === 'simple' || !onJsonTextChange ? (
          <div className="grid grid-cols-1 gap-4 pt-4 pb-2 md:pb-5">
            <div className="grid grid-cols-1 gap-2">
              <Label htmlFor="name">
                <Trans>Name</Trans>
              </Label>
              <Input
                id="name"
                ref={nameInputRef}
                placeholder={t`Server name (used to prefix tools)`}
                value={newServerName}
                onChange={(e) => form.changeName(e.target.value)}
              />
            </div>

            <div className="grid grid-cols-1 gap-2">
              <div className="flex items-center gap-2">
                <Label htmlFor="url">
                  <Trans>Server URL</Trans>
                </Label>
                {urlTooltip && <LabelTooltip>{urlTooltip}</LabelTooltip>}
              </div>
              <Input
                id="url"
                placeholder="http://localhost:8000/mcp/"
                value={newServerUrl}
                onChange={(e) => form.changeUrl(e.target.value)}
                onBlur={handleUrlBlur}
                onKeyDown={onUrlKeyDown}
                aria-invalid={urlValidation?.ok === false}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
              {urlValidation?.ok === false && (
                <p className="text-[length:var(--font-size-xs)] text-destructive">{i18n._(urlValidation.reason)}</p>
              )}
              {!urlTooltip && (
                <p className="text-[length:var(--font-size-xs)] text-muted-foreground">
                  <Trans>
                    A URL, or paste an iroh ticket from your bridge for a peer-to-peer connection (a bare NodeId works
                    only if the peer is discoverable).
                  </Trans>
                </p>
              )}
            </div>

            {/* iroh dials a peer bridge by NodeId/ticket — no transport
                Select, credential, or probe (the link is encrypted and
                allowlist-gated, verified on first use). */}
            {isIroh && appNodeId ? (
              <IrohPairingPanel appNodeId={appNodeId} />
            ) : (
              <>
                <div className="grid grid-cols-1 gap-2">
                  <Label htmlFor="transport">
                    <Trans>Transport</Trans>
                  </Label>
                  <Select
                    value={newServerTransport}
                    onValueChange={(value) => form.changeTransport(value as MCPTransportType)}
                  >
                    <SelectTrigger id="transport" className="w-full rounded-lg">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="http">HTTP</SelectItem>
                      <SelectItem value="sse">SSE</SelectItem>
                    </SelectContent>
                  </Select>
                  {transportHint && (
                    <p className="text-[length:var(--font-size-xs)] text-muted-foreground">{transportHint}</p>
                  )}
                </div>

                {!hideTokenField && (
                  <div className="grid grid-cols-1 gap-2">
                    <Label htmlFor="token">
                      <Trans>Credential (optional)</Trans>
                    </Label>
                    <Input
                      id="token"
                      type="password"
                      autoComplete="off"
                      placeholder={
                        form.hasStoredBearerToken && !form.isClearingStoredToken
                          ? '••••••••••••••••'
                          : t`Bearer token or API key`
                      }
                      value={newServerToken}
                      onChange={(e) => form.changeToken(e.target.value)}
                    />
                    {form.hasStoredBearerToken && !newServerToken && (
                      <Button type="button" variant="ghost" className="mt-1" onClick={form.toggleClearStoredToken}>
                        {form.isClearingStoredToken ? (
                          <Trans>Keep saved credential</Trans>
                        ) : (
                          <Trans>Clear saved credential</Trans>
                        )}
                      </Button>
                    )}
                    {form.isStoredCredentialLeftBehind && (
                      <p className="text-[length:var(--font-size-xs)] text-muted-foreground">
                        {form.isOAuthEdit ? (
                          <Trans>
                            The saved authorization only works with the previous URL. Authorize again after saving.
                          </Trans>
                        ) : (
                          <Trans>
                            The saved credential is only sent to the URL it was saved for. Enter it again to use this
                            URL.
                          </Trans>
                        )}
                      </p>
                    )}
                  </div>
                )}

                {isUrlReady && (
                  <Button onClick={testConnection} disabled={isTestingConnection} variant="outline" className="w-full">
                    {isTestingConnection ? <Trans>Testing connection…</Trans> : <Trans>Test connection</Trans>}
                  </Button>
                )}

                {testResult.kind === 'success' && (
                  <ResultStatusCard
                    tone="success"
                    icon={<Check className="h-4 w-4" />}
                    title={t`Connection successful!`}
                  >
                    {serverCapabilities.length > 0 && (
                      <div className="mt-3">
                        <p className="text-sm font-medium text-foreground">
                          <Trans>Available tools:</Trans>
                        </p>
                        <ul className="text-sm text-muted-foreground mt-1 space-y-1 max-h-40 overflow-y-auto">
                          {serverCapabilities.map((capability, index) => (
                            <li key={index} className="flex items-center gap-2">
                              <div className="w-1 h-1 bg-muted-foreground rounded-full" />
                              {capability}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </ResultStatusCard>
                )}

                {failurePanel && (
                  <ResultStatusCard
                    tone={failurePanel.tone}
                    icon={failurePanel.icon}
                    title={i18n._(failurePanel.title)}
                  >
                    <p className="text-sm mt-1 text-muted-foreground">{i18n._(failurePanel.body)}</p>
                  </ResultStatusCard>
                )}
              </>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 pt-4 pb-2 md:pb-5">
            <div className="grid grid-cols-1 gap-2">
              <Label htmlFor="json-config">
                <Trans>Servers JSON</Trans>
              </Label>
              <Textarea
                id="json-config"
                className="font-mono text-[length:var(--font-size-xs)] min-h-48 max-h-[40vh] overflow-y-auto resize-none"
                placeholder={
                  '{\n  "mcpServers": {\n    "example": {\n      "url": "https://example.com/mcp"\n    }\n  }\n}'
                }
                value={jsonText}
                onChange={(e) => onJsonTextChange(e.target.value)}
              />
              <p className="text-[length:var(--font-size-xs)] text-muted-foreground">
                <Trans>
                  Paste an <code>mcpServers</code> config. Only remote (http/sse) servers are supported; non-Bearer auth
                  headers are ignored.
                </Trans>
              </p>
            </div>
          </div>
        )}

        {errorPanel && (
          <div className="mb-2">
            <ResultStatusCard tone="destructive" icon={<X className="h-4 w-4" />} title={errorPanel.title}>
              <p className="text-sm text-muted-foreground mt-1 whitespace-pre-line">{errorPanel.body}</p>
            </ResultStatusCard>
          </div>
        )}
      </div>

      <FormFooter className={onBack ? 'items-center justify-between' : undefined}>
        {onBack ? (
          <BackButton onClick={onBack} disabled={isSavePending} />
        ) : (
          <ResponsiveModalCancel onClick={onCancel}>
            <Trans>Cancel</Trans>
          </ResponsiveModalCancel>
        )}
        {renderPrimaryAction()}
      </FormFooter>
    </div>
  )
}
