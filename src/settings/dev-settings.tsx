/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { ModificationIndicator } from '@/components/modification-indicator'
import { ServerConnectionForm } from '@/components/server-connection'
import { Input } from '@/components/ui/input'
import { PageHeader } from '@/components/ui/page-header'
import {
  SettingRow,
  SettingsGroup,
  SettingsPageShell,
  SettingsSection,
  SettingsSections,
  settingsRowBoxClass,
} from '@/components/settings/settings-list'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { initialLocalSettings, useLocalSettingsStore } from '@/stores/local-settings-store'
import { isTauri } from '@/lib/platform'
import { useShallow } from 'zustand/react/shallow'
import { Trans, useLingui } from '@lingui/react/macro'

export default function DevSettingsPage() {
  const { t } = useLingui()
  const settings = useLocalSettingsStore(
    useShallow((s) => ({
      cloudUrl: s.cloudUrl,
      isNativeFetchEnabled: s.isNativeFetchEnabled,
      debugPosthog: s.debugPosthog,
    })),
  )
  const { cloudUrl, isNativeFetchEnabled, debugPosthog } = settings
  const setLocalSetting = useLocalSettingsStore((s) => s.setLocalSetting)

  const isModified = <K extends keyof typeof settings>(key: K) => settings[key] !== initialLocalSettings[key]

  const resetSetting = <K extends keyof typeof initialLocalSettings>(key: K) =>
    setLocalSetting(key, initialLocalSettings[key])

  return (
    <SettingsPageShell>
      <PageHeader title="Developer Settings" />
      <SettingsSections>
        <SettingsSection title="Network">
          <SettingsGroup>
            {cloudUrl ? (
              <SettingRow
                label={
                  <label htmlFor="developer-cloud-url">
                    <Trans>Thunderbolt Server</Trans>
                  </label>
                }
                description={
                  <Trans>
                    Reset local data before choosing a different server so account credentials and data stay separate.
                  </Trans>
                }
                wide
              >
                <Input
                  id="developer-cloud-url"
                  type="url"
                  value={cloudUrl}
                  readOnly
                  aria-label={t`Thunderbolt Server`}
                  className="w-full"
                />
              </SettingRow>
            ) : (
              <div className={settingsRowBoxClass}>
                <ServerConnectionForm />
              </div>
            )}
            <SettingRow
              label={
                <ModificationIndicator
                  as="label"
                  hasModifications={isModified('isNativeFetchEnabled')}
                  onReset={() => resetSetting('isNativeFetchEnabled')}
                >
                  Use Native Fetch
                </ModificationIndicator>
              }
              description="Proxy HTTP requests through Tauri to bypass CORS"
            >
              <Tooltip>
                <TooltipTrigger asChild>
                  <span>
                    <Switch
                      checked={isNativeFetchEnabled}
                      onCheckedChange={(value) => setLocalSetting('isNativeFetchEnabled', value)}
                      disabled={!isTauri()}
                    />
                  </span>
                </TooltipTrigger>
                {!isTauri() && (
                  <TooltipContent sideOffset={4}>Native HTTP is only available in the Tauri app.</TooltipContent>
                )}
              </Tooltip>
            </SettingRow>
          </SettingsGroup>
        </SettingsSection>

        <SettingsSection title="Analytics">
          <SettingsGroup>
            <SettingRow
              label={
                <ModificationIndicator
                  as="label"
                  hasModifications={isModified('debugPosthog')}
                  onReset={() => resetSetting('debugPosthog')}
                >
                  Debug PostHog
                </ModificationIndicator>
              }
              description="Enable verbose analytics logging in the console"
            >
              <Switch checked={debugPosthog} onCheckedChange={(value) => setLocalSetting('debugPosthog', value)} />
            </SettingRow>
          </SettingsGroup>
        </SettingsSection>
      </SettingsSections>
    </SettingsPageShell>
  )
}
