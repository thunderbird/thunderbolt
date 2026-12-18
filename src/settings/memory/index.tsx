/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { PageHeader } from '@/components/ui/page-header'
import { Switch } from '@/components/ui/switch'
import {
  SettingRow,
  SettingsGroup,
  SettingsPageShell,
  SettingsSection,
  SettingsSections,
} from '@/components/settings/settings-list'
import { MemoryConnections } from '@/settings/memory-connections'
import { SettingsDrillIn } from '@/components/settings/settings-drill-in'
import { useSettingsItemNavigation } from '@/layout/settings-modal'
import { useState } from 'react'
import { useParams } from 'react-router'
import { ConnectionFlowPage } from '@/settings/connections'
import { MemoryDocumentPage } from './memory-document-page'
import { useMemorySettingsState } from './use-memory-settings-state'

const memoryPath = '/settings/memory'
const builtInMemoryPath = `${memoryPath}/built-in`

type MemoryItemPageProps = {
  /** The URL below `/settings/memory`. */
  item: string
  initialEditContent?: string
  onClose: () => void
}

/** The open Memory item page. */
const MemoryItemPage = ({ item, initialEditContent, onClose }: MemoryItemPageProps) => {
  if (item === 'built-in') {
    return <MemoryDocumentPage initialEditContent={initialEditContent} onClose={onClose} />
  }
  if (item === 'new') {
    return <ConnectionFlowPage memoryOnly onClose={onClose} />
  }
  return <ConnectionFlowPage key={item} mcpServerId={item} onClose={onClose} />
}

const MemorySettingsPage = () => {
  const { t } = useLingui()
  const page = useMemorySettingsState()
  const goToItem = useSettingsItemNavigation()
  // Item pages: built-in memory, the provider picker (`new`), or a provider's connection (its server id).
  // The `memory/*` route hands over the rest of the URL.
  const item = useParams()['*'] ?? ''
  // Edit opens the page in its editor. That is a way in, not a place, so it stays out of the URL.
  const [initialEditContent, setInitialEditContent] = useState<string>()
  const openBuiltIn = (editContent?: string) => {
    setInitialEditContent(editContent)
    goToItem(builtInMemoryPath)
  }
  const backToMemory = () => goToItem(memoryPath)
  const memoryDisabled = !page.memoryEnabled.value || page.memoryEnabled.isLoading
  return (
    <SettingsDrillIn
      backLabel={t`Memory`}
      detail={item && <MemoryItemPage item={item} initialEditContent={initialEditContent} onClose={backToMemory} />}
    >
      <SettingsPageShell>
        <PageHeader title={t`Memory`} />
        <SettingsSections>
          <SettingsSection title={t`Behavior`}>
            <SettingsGroup>
              <SettingRow
                label={
                  <label htmlFor="memory-enabled">
                    <Trans>Saved memories</Trans>
                  </label>
                }
                description={<Trans>Allow agents to recall and share info across sessions.</Trans>}
              >
                <Switch
                  id="memory-enabled"
                  aria-label={t`Saved memories`}
                  checked={page.memoryEnabled.value}
                  onCheckedChange={page.toggleMemory}
                  disabled={page.pending || page.memoryEnabled.isLoading}
                />
              </SettingRow>
              <SettingRow
                label={
                  <label htmlFor="session-history-enabled">
                    <Trans>Reference earlier chats</Trans>
                  </label>
                }
                description={<Trans>Allow agents to view previous chat sessions.</Trans>}
              >
                <Switch
                  id="session-history-enabled"
                  aria-label={t`Reference earlier chats`}
                  checked={page.sessionHistoryEnabled.value}
                  onCheckedChange={page.toggleHistory}
                  disabled={page.pending || page.sessionHistoryEnabled.isLoading}
                />
              </SettingRow>
            </SettingsGroup>
          </SettingsSection>
          <fieldset
            disabled={memoryDisabled}
            aria-labelledby="memory-provider-heading"
            className="flex min-w-0 flex-col gap-10 disabled:opacity-50"
          >
            <MemoryConnections
              selectedProvider={page.memoryProvider.value}
              onSelect={page.selectProvider}
              disabled={memoryDisabled || page.pending || page.preview !== null || page.memoryProvider.isLoading}
              builtinMemory={{
                content: page.content,
                isLoading: page.isLoading,
                onEdit: () => openBuiltIn(page.content),
                onView: () => openBuiltIn(),
              }}
              onAdd={() => goToItem(`${memoryPath}/new`)}
              onManage={(mcpServerId) => goToItem(`${memoryPath}/${mcpServerId}`)}
            />
            {page.error && page.preview === null && (
              <p role="alert" className="text-sm text-destructive">
                {page.error}
              </p>
            )}
          </fieldset>
        </SettingsSections>
      </SettingsPageShell>
    </SettingsDrillIn>
  )
}
export default MemorySettingsPage
