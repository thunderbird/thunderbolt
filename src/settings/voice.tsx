/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Voice provider settings (THU-718). Pick the hosted Thunderbolt engine or point
 * voice mode at any OpenAI-compatible `/v1/audio/*` endpoint — another provider
 * or a self-hosted local server (Kokoro-FastAPI, speaches, LocalAI, …). Config is
 * device-local (holds a key + machine-specific URL) and applies on the next voice
 * turn.
 */
import { useAppName } from '@/lib/branding-selectors'
import { Trans, useLingui } from '@lingui/react/macro'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { PageHeader } from '@/components/ui/page-header'
import {
  SettingRow,
  SettingsGroup,
  SettingsPageShell,
  SettingsSection,
  SettingsSections,
} from '@/components/settings/settings-list'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { type VoiceProviderConfig, useLocalSettingsStore } from '@/stores/local-settings-store'
import { CheckCircle2, Loader2, XCircle } from 'lucide-react'
import type { ReactNode } from 'react'
import { useVoiceSettingsState } from './use-voice-settings-state'

type TextControlProps = {
  id: string
  value: string
  placeholder?: string
  type?: string
  onChange: (value: string) => void
}

const TextControl = ({ id, value, placeholder, type = 'text', onChange }: TextControlProps) => (
  <Input id={id} type={type} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
)

/**
 * A model/voice picker: a dropdown once the server's models are discovered,
 * degrading to free text when nothing was returned (server unreachable, or a
 * plain server that doesn't list models). The current value is always
 * selectable even if it isn't in the discovered set (e.g. a value persisted
 * before discovery, or a manually entered id).
 */
const ComboControl = ({ options, ...props }: TextControlProps & { options: string[] }) => {
  if (options.length === 0) {
    return <TextControl {...props} />
  }
  const items = props.value && !options.includes(props.value) ? [props.value, ...options] : options
  return (
    <Select value={props.value} onValueChange={props.onChange}>
      <SelectTrigger id={props.id} className="w-full">
        <SelectValue placeholder={props.placeholder} />
      </SelectTrigger>
      <SelectContent>
        {items.map((item) => (
          <SelectItem key={item} value={item}>
            {item}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/** A setting row whose label names the control beside it. */
const FieldRow = ({
  id,
  label,
  description,
  children,
}: {
  id: string
  label: string
  description?: ReactNode
  children: ReactNode
}) => (
  <SettingRow label={<label htmlFor={id}>{label}</label>} description={description} wide>
    <div className="w-full">{children}</div>
  </SettingRow>
)

/** The result of the last model load or connection test, if it has anything to say. */
const ConnectionStatus = ({ ui }: { ui: ReturnType<typeof useVoiceSettingsState> }) => {
  if (ui.conn.status === 'ok') {
    return (
      <span className="flex items-center gap-1.5 text-primary">
        <CheckCircle2 className="size-4 shrink-0" />
        {ui.conn.detail}
      </span>
    )
  }
  if (ui.conn.status === 'error') {
    return (
      <span className="flex items-start gap-1.5 text-destructive">
        <XCircle className="mt-0.5 size-4 shrink-0" />
        <span className="min-w-0 break-words">{ui.conn.detail}</span>
      </span>
    )
  }
  if (ui.models !== null && ui.models.stt.length === 0 && ui.models.tts.length === 0) {
    return (
      <Trans>
        No models returned (server unreachable, or it doesn’t list models). Enter model and voice ids manually.
      </Trans>
    )
  }
  return null
}

export const VoiceSettingsPage = () => {
  const { t } = useLingui()
  const appName = useAppName()
  const config = useLocalSettingsStore((s) => s.voiceProvider)
  const setLocalSetting = useLocalSettingsStore((s) => s.setLocalSetting)
  const ui = useVoiceSettingsState(config)
  const { runTest, loadModels } = ui

  const update = (patch: Partial<VoiceProviderConfig>) => setLocalSetting('voiceProvider', { ...config, ...patch })
  const isCustom = config.kind === 'openai-compatible'
  const canTest = isCustom && config.baseUrl.trim().length > 0

  const sttOptions = ui.models?.stt ?? []
  const ttsOptions = (ui.models?.tts ?? []).map((m) => m.id)
  const voiceOptions = ui.models?.tts.find((m) => m.id === config.ttsModel)?.voices ?? []

  return (
    <SettingsPageShell>
      <PageHeader title={t`Voice`} />
      <SettingsSections>
        <SettingsSection title={t`Voice engine`}>
          <SettingsGroup>
            <FieldRow
              id="voice-provider"
              label={t`Provider`}
              description={
                isCustom ? (
                  <Trans>
                    Point at any server exposing /v1/audio/transcriptions and /v1/audio/speech. Its CORS must allow this
                    app’s origin.
                  </Trans>
                ) : (
                  <Trans>Speech-to-text and text-to-speech run in Thunderbolt’s confidential enclave.</Trans>
                )
              }
            >
              <Select
                value={config.kind}
                onValueChange={(kind) => update({ kind: kind as VoiceProviderConfig['kind'] })}
              >
                <SelectTrigger id="voice-provider" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="thunderbolt">
                    <Trans>{appName} (hosted, private)</Trans>
                  </SelectItem>
                  <SelectItem value="openai-compatible">
                    <Trans>Custom — OpenAI-compatible endpoint</Trans>
                  </SelectItem>
                </SelectContent>
              </Select>
            </FieldRow>
          </SettingsGroup>
        </SettingsSection>

        {isCustom && (
          <SettingsSection title={t`Endpoint`}>
            <SettingsGroup>
              <FieldRow
                id="voice-base-url"
                label={t`Base URL`}
                description={t`Include the version prefix (e.g. /v1). Then hit “Load models” to populate the pickers below.`}
              >
                <TextControl
                  id="voice-base-url"
                  placeholder="http://localhost:8880/v1"
                  value={config.baseUrl}
                  onChange={(baseUrl) => update({ baseUrl })}
                />
              </FieldRow>
              <FieldRow
                id="voice-api-key"
                label={t`API key`}
                description={t`Optional — leave blank for local servers that don’t require auth.`}
              >
                <TextControl
                  id="voice-api-key"
                  type="password"
                  value={config.apiKey}
                  onChange={(apiKey) => update({ apiKey })}
                />
              </FieldRow>
              <FieldRow id="voice-stt-model" label={t`STT model`}>
                <ComboControl
                  id="voice-stt-model"
                  placeholder="whisper-large-v3-turbo"
                  options={sttOptions}
                  value={config.sttModel}
                  onChange={(sttModel) => update({ sttModel })}
                />
              </FieldRow>
              <FieldRow id="voice-tts-model" label={t`TTS model`}>
                <ComboControl
                  id="voice-tts-model"
                  placeholder="kokoro"
                  options={ttsOptions}
                  value={config.ttsModel}
                  onChange={(ttsModel) => update({ ttsModel })}
                />
              </FieldRow>
              <FieldRow id="voice-tts-voice" label={t`TTS voice`}>
                <ComboControl
                  id="voice-tts-voice"
                  placeholder="af_bella"
                  options={voiceOptions}
                  value={config.ttsVoice}
                  onChange={(ttsVoice) => update({ ttsVoice })}
                />
              </FieldRow>
              <SettingRow label={t`Connection`} description={<ConnectionStatus ui={ui} />} wide>
                <div className="flex w-full flex-wrap gap-2 md:justify-end">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={loadModels}
                    disabled={!canTest || ui.loadingModels}
                  >
                    {ui.loadingModels && <Loader2 className="size-4 animate-spin" />}
                    <Trans>Load models</Trans>
                  </Button>
                  <Button type="button" size="sm" onClick={runTest} disabled={!canTest || ui.conn.status === 'testing'}>
                    {ui.conn.status === 'testing' && <Loader2 className="size-4 animate-spin" />}
                    <Trans>Test connection</Trans>
                  </Button>
                </div>
              </SettingRow>
            </SettingsGroup>
          </SettingsSection>
        )}
      </SettingsSections>
    </SettingsPageShell>
  )
}

export default VoiceSettingsPage
