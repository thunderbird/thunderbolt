/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useId } from 'react'
import { shouldDisableAddModel } from '@/settings/models/model-policy'
import { useProviderVisibility } from '@/providers/use-provider-visibility'
import { getOtariBrowserReturn, getOtariBrowserDraft } from '@/lib/otari-browser-auth'
import { OtariConnection } from '@/components/otari-connection'
import { Trans, useLingui } from '@lingui/react/macro'
import { Loader2, Monitor } from 'lucide-react'
import { AppLogo } from '@/components/app-logo'
import { AccountEntryForm } from '@/account-entry/account-entry-form'
import { useAccountConnectionState } from '@/account-entry/use-account-connection-state'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ProviderConnectionButton } from '@/components/provider-connection-button'
import { cn } from '@/lib/utils'
import { AddModelForm } from '@/settings/models/add-model-form'
import { OnboardingChoiceCard } from './onboarding-choice-card'
import { OnboardingActionButtons } from './onboarding-action-buttons'
import { OnboardingStepHeader } from './onboarding-step-header'
import { ProviderBrandLogo } from '@/components/provider-brand-logo'
import { useOnboardingModelState } from './use-onboarding-model-state'
import { useOnboardingProviderState } from './use-onboarding-provider-state'

type OnboardingModelStepProps = {
  onBack?: () => void
  onContinue?: () => void
  onSkip?: () => void
  onOwnAi?: () => void
  initialView?: 'cloud' | 'choices'
}

const OnboardingModelStep = (props: OnboardingModelStepProps) => {
  const { otariEnabled, isLoading } = useProviderVisibility()
  const modelState = useOnboardingModelState()
  if (isLoading || modelState.isLoading) {
    return <Loader2 className="size-6 animate-spin self-center text-muted-foreground" />
  }
  return (
    <OnboardingModelStepContent
      key={String(otariEnabled)}
      {...props}
      otariEnabled={otariEnabled}
      modelState={modelState}
    />
  )
}

const OnboardingModelStepContent = ({
  onBack,
  onContinue,
  onSkip,
  onOwnAi,
  initialView = 'choices',
  otariEnabled,
  modelState,
}: OnboardingModelStepProps & { otariEnabled: boolean; modelState: ReturnType<typeof useOnboardingModelState> }) => {
  const { t } = useLingui()
  const addProviderFormId = useId()
  const { connectedProviders, isLoading, disconnectProvider } = modelState
  const serverState = useAccountConnectionState()
  const state = useOnboardingProviderState(
    connectedProviders,
    undefined,
    onContinue,
    otariEnabled && (getOtariBrowserReturn('onboarding') || getOtariBrowserDraft('onboarding'))
      ? { initialProvider: 'otari', initialView: 'otari' }
      : {
          initialProvider: connectedProviders[0] ?? 'openrouter',
          initialView,
        },
  )
  const busy = state.isConnecting || state.isDisconnecting || state.addForm.isPending || serverState.isBusy
  const isConnectionStep = state.view === 'openrouter' || state.view === 'tinfoil'
  const addProviderDisabled = shouldDisableAddModel({
    isPending: state.addForm.isPending,
    isFormValid: state.addForm.form.formState.isValid,
    provider: state.addForm.form.watch('provider'),
    connectionStatus: state.addForm.connectionStatus,
  })
  const providerName = state.provider === 'tinfoil' ? 'Tinfoil' : 'OpenRouter'
  const back = () => {
    if (state.view === 'cloud') {
      if (serverState.isBusy) {
        return
      }
      const isCheckingEmail = serverState.waitlist.state.status === 'checkEmail'
      serverState.goBack()
      if (!isCheckingEmail) {
        onBack?.()
      }
    } else if (state.view === 'choices') {
      onBack?.()
    } else if (state.view === 'manual' || state.showApiKey) {
      state.cancelConnection()
    } else {
      state.showChoices()
    }
  }

  if (state.view === 'otari') {
    return <OtariConnection onSaved={onContinue} onBack={state.showChoices} onSkip={onSkip} onboarding />
  }

  return (
    <div className="flex min-h-0 w-full flex-1 flex-col">
      <div className="flex min-h-0 w-full flex-1 flex-col overflow-y-auto px-6 py-4">
        <div className={cn('flex flex-1 flex-col gap-5', state.view !== 'other' && 'justify-center')}>
          {state.view === 'choices' && (
            <>
              <div className="mb-2 flex flex-col items-center gap-4 text-center font-sans">
                <AppLogo size={64} />
                <div className="space-y-2">
                  <h2 className="font-heading text-2xl font-normal tracking-tight">
                    <Trans>Connect your AI</Trans>
                  </h2>
                  <p className="text-sm text-muted-foreground">
                    <Trans>How would you like to power your agent?</Trans>
                  </p>
                </div>
              </div>
              <fieldset aria-label={t`AI provider`} className="flex min-w-0 flex-col gap-3 [&_label>span]:font-normal">
                <OnboardingChoiceCard
                  name="ai-provider"
                  value="openrouter"
                  label={t`OpenRouter`}
                  disabled={busy}
                  icon={<ProviderBrandLogo provider="openrouter" />}
                  checked={state.selection === 'openrouter'}
                  onSelect={() => state.selectProvider('openrouter')}
                />
                <OnboardingChoiceCard
                  name="ai-provider"
                  value="tinfoil"
                  label={t`Tinfoil`}
                  disabled={busy}
                  icon={<ProviderBrandLogo provider="tinfoil" />}
                  checked={state.selection === 'tinfoil'}
                  onSelect={() => state.selectProvider('tinfoil')}
                />
                {otariEnabled && (
                  <OnboardingChoiceCard
                    name="ai-provider"
                    value="otari"
                    label={t`Otari`}
                    disabled={busy}
                    icon={<ProviderBrandLogo provider="otari" />}
                    checked={state.selection === 'otari'}
                    onSelect={() => state.selectProvider('otari')}
                  />
                )}
                <OnboardingChoiceCard
                  name="ai-provider"
                  value="custom"
                  label={t`Other provider`}
                  disabled={busy}
                  icon={<Monitor className="size-6" aria-hidden="true" />}
                  checked={state.selection === 'custom'}
                  onSelect={() => state.selectProvider('custom')}
                />
              </fieldset>
            </>
          )}
          {state.view === 'cloud' && (
            <AccountEntryForm
              serverState={serverState}
              onOwnAi={() => {
                serverState.leaveSignIn()
                onOwnAi?.()
              }}
            />
          )}
          {isConnectionStep && (
            <>
              <OnboardingStepHeader
                icon={<ProviderBrandLogo provider={state.provider} className="size-10" />}
                title={<Trans>Connect {providerName}</Trans>}
                description={<Trans>Connect your account to power your agents.</Trans>}
              />
              <div className="mx-auto mt-5 flex w-full max-w-xs flex-col gap-3">
                {state.showApiKey && !state.isConnected ? (
                  <form
                    className="flex flex-col gap-3"
                    onSubmit={(event) => {
                      event.preventDefault()
                      void state.connectApiKey()
                    }}
                  >
                    <Label htmlFor="provider-api-key">
                      <Trans>API Key</Trans>
                    </Label>
                    <Input
                      id="provider-api-key"
                      type="password"
                      autoComplete="off"
                      disabled={busy}
                      {...state.addForm.form.register('apiKey')}
                    />
                    <Button
                      type="submit"
                      disabled={busy || !state.addForm.form.watch('apiKey')?.trim()}
                      isLoading={busy}
                    >
                      <Trans>Connect</Trans>
                    </Button>
                    <Button
                      type="button"
                      variant="link"
                      size="sm"
                      className="text-muted-foreground"
                      onClick={state.cancelConnection}
                      disabled={busy}
                    >
                      <Trans>Use sign-in instead</Trans>
                    </Button>
                  </form>
                ) : (
                  <>
                    <ProviderConnectionButton
                      isConnected={state.isConnected}
                      isProcessing={busy || isLoading}
                      connectLabel={t`Connect ${providerName}`}
                      connectedLabel={t`Connected`}
                      connectingLabel={state.isDisconnecting ? t`Disconnecting…` : t`Connecting…`}
                      onConnect={state.connectSelectedProvider}
                      onCancel={state.isConnecting && !state.addForm.isPending ? state.cancelConnection : undefined}
                      onDisconnect={() => state.disconnectProvider(() => disconnectProvider(state.provider))}
                      className="w-full"
                    />
                    <div className="flex min-h-[var(--touch-height-sm)] justify-center">
                      {!state.isConnected && !busy && (
                        <Button
                          variant="link"
                          size="sm"
                          className="text-sm font-normal text-muted-foreground"
                          onClick={state.useApiKey}
                        >
                          <Trans>Use an API key instead</Trans>
                        </Button>
                      )}
                    </div>
                  </>
                )}
                {state.showApiKey && state.isConnecting && !state.addForm.isPending && (
                  <Button variant="ghost" size="sm" onClick={state.cancelConnection}>
                    <Trans>Cancel connection</Trans>
                  </Button>
                )}
              </div>
            </>
          )}
          {state.view === 'manual' && (
            <>
              <OnboardingStepHeader
                icon={<ProviderBrandLogo provider={state.provider} className="size-10" />}
                title={<Trans>Connect {providerName}</Trans>}
                description={<Trans>Finish connecting in your browser, then paste the authorization code here.</Trans>}
              />
              <div className="flex flex-col gap-3">
                <Label htmlFor="provider-code">
                  <Trans>Authorization code</Trans>
                </Label>
                <Input
                  id="provider-code"
                  value={state.code}
                  onChange={(event) => state.setCode(event.target.value)}
                  autoComplete="off"
                  disabled={busy}
                />
                <Button onClick={state.submitCode} disabled={!state.code.trim() || busy} isLoading={busy}>
                  <Trans>Connect {providerName}</Trans>
                </Button>
                <Button variant="ghost" onClick={state.cancelConnection}>
                  <Trans>Cancel connection</Trans>
                </Button>
              </div>
            </>
          )}
          {state.view === 'other' && (
            <>
              <OnboardingStepHeader title={<Trans>Add a provider</Trans>} />
              <AddModelForm
                {...state.addForm}
                id={addProviderFormId}
                showFooter={false}
                showSupportsTools={false}
                onSubmit={(values) => state.addForm.onSubmit({ ...values, supportsTools: true })}
              />
            </>
          )}
          {state.error && (
            <p role="alert" className="text-sm text-destructive">
              {state.error}
            </p>
          )}
        </div>
      </div>
      <div className="relative flex w-full shrink-0 px-5 pt-2">
        <OnboardingActionButtons
          onBack={back}
          onContinue={state.view === 'other' ? undefined : state.continueSelection}
          continueForm={state.view === 'other' ? addProviderFormId : undefined}
          onSkip={() => {
            if (serverState.isBusy) {
              return
            }
            if (state.view === 'cloud') {
              serverState.leaveSignIn()
            } else {
              state.cancelConnection()
            }
            onSkip?.()
          }}
          showBack
          showSkip={Boolean(onSkip) && state.view !== 'cloud'}
          skipDisabled={state.isDisconnecting || state.addForm.isPending || serverState.isBusy}
          showContinue={state.view === 'choices' || state.view === 'other' || isConnectionStep}
          backDisabled={busy}
          continueDisabled={
            busy ||
            isLoading ||
            (isConnectionStep && !state.isConnected) ||
            (state.view === 'other' && addProviderDisabled)
          }
        />
      </div>
    </div>
  )
}

export default OnboardingModelStep
