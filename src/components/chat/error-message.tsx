/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { maxRetries } from '@/chats/chat-instance'
import { projectAgentUnavailableMessage } from '@/agent-execution/project-agent'
import {
  type ChatErrorKind,
  getChatErrorKind,
  getInferenceQuotaWindow,
  type InferenceQuotaWindow,
  isAgentInstructionsTooLargeError,
  isAgentProviderUnavailableError,
  isAgentRunInProgressError,
  isContextOverflowError,
  isContextWindowTooSmallError,
  isRateLimitError,
  isToolSupportRejectionError,
} from '@/lib/error-utils'
import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import { Loader2 } from 'lucide-react'
import { memo } from 'react'

const defaultChatErrorMessage = msg`Something went wrong. Please try again.`
const causeSpecificErrorMessages: Partial<Record<ChatErrorKind, MessageDescriptor>> = {
  attestation: msg`Couldn't verify the secure AI connection. This is usually temporary — try again in a moment.`,
  timeout: msg`The AI provider took too long to respond. Try again.`,
  provider: msg`The AI provider is having trouble right now. Try again in a moment.`,
  network: msg`Connection problem. Check your internet and try again.`,
  'connection-lost': msg`The agent connection was lost during the previous turn. Retrying may repeat actions the agent already performed.`,
  'tools-unsupported': msg`This model doesn't support tools.`,
  'context-too-small': msg`This model's context window is too small for the assistant's instructions and tools. Turn off tools, or choose a model with a larger context window.`,
  'agent-unavailable': msg`This agent was disabled or deleted. Choose another agent to continue.`,
  'output-limit': msg`The model ran out of room before it could answer. Try again, or ask for something smaller.`,
  'model-unavailable': msg`This model is no longer available. Choose another model to continue.`,
  'model-setup': msg`This organization model isn't working. Ask your administrator to check it, or choose another model.`,
}
const inferenceQuotaMessages = {
  '5h': msg`You've reached your AI usage limit for the current 5-hour window. Try again later.`,
  '7d': msg`You've reached your AI usage limit for the current 7-day window. Try again later.`,
} satisfies Record<InferenceQuotaWindow, MessageDescriptor>

const agentExecutionErrorMessages = new Map<string, MessageDescriptor>([
  [
    projectAgentUnavailableMessage,
    msg`This agent cannot use the project's environment. Choose the built-in agent or move this chat out of the project.`,
  ],
  [
    'This model cannot run on this computer. Choose a tool-capable supported model.',
    msg`This model cannot run on this computer. Choose a tool-capable supported model.`,
  ],
  ['Cloud execution is not available yet', msg`Cloud execution is not available yet`],
  ['Computer execution requires the desktop app', msg`Computer execution requires the desktop app`],
  ['Choose a working folder before using this computer', msg`Choose a working folder before using this computer`],
  ['Choose a tool-capable model to use this computer', msg`Choose a tool-capable model to use this computer`],
])

const agentRunInProgressMessage = msg`The agent is still finishing your previous message. Try again in a minute.`
const agentProviderUnavailableMessage = msg`This agent's model provider isn't set up. Ask your administrator to check it, or choose another agent.`
const agentInstructionsTooLargeMessage = msg`The instructions from your skills or project are too long for this agent. Shorten a long skill or the project's instructions, then try again.`

/** Resolve final chat error copy after automatic retries stop. */
const getFinalChatErrorMessage = (error?: Error | null): MessageDescriptor => {
  const executionMessage = error && agentExecutionErrorMessages.get(error.message)
  if (executionMessage) {
    return executionMessage
  }
  if (isAgentRunInProgressError(error)) {
    return agentRunInProgressMessage
  }
  if (isAgentInstructionsTooLargeError(error)) {
    return agentInstructionsTooLargeMessage
  }
  if (isAgentProviderUnavailableError(error)) {
    return agentProviderUnavailableMessage
  }
  const kind = getChatErrorKind(error)
  return (kind && causeSpecificErrorMessages[kind]) || defaultChatErrorMessage
}

type ErrorMessageProps = {
  retryCount: number
  retriesExhausted: boolean
  error?: Error | null
  onRetry?: () => void
  /** True when the turn failed on an unreadable attachment with no delivery mode
   *  left to try — shows file-specific guidance instead of the generic message. */
  deliveryExhausted?: boolean
  /** Turns tools off for the selected model and retries; offered only when the
   *  model rejected the turn's tools. */
  onTurnOffTools?: () => void
  /** Disables the turn-off-tools button while the setting is saved. */
  isTurningOffTools?: boolean
}

export const ErrorMessage = memo(
  ({
    retryCount,
    retriesExhausted,
    error,
    onRetry,
    deliveryExhausted,
    onTurnOffTools,
    isTurningOffTools,
  }: ErrorMessageProps) => {
    const { i18n } = useLingui()
    const runInProgress = isAgentRunInProgressError(error)
    // A run still in progress is retried after a delay, so it is not shown as a rate limit.
    const rateLimited = isRateLimitError(error) && !runInProgress
    const inferenceQuotaWindow = getInferenceQuotaWindow(error)

    // Show rate limit message immediately — don't auto-retry since the server told us to slow down
    if (rateLimited) {
      return (
        <div className="px-4 py-3 rounded-2xl bg-warning/10 mr-auto w-full mt-2">
          {inferenceQuotaWindow ? (
            <div className="space-y-1">
              <p className="font-medium text-foreground text-[length:var(--font-size-body)]">
                <Trans>AI usage limit reached</Trans>
              </p>
              <p className="text-foreground text-[length:var(--font-size-body)]">
                {i18n._(inferenceQuotaMessages[inferenceQuotaWindow])}
              </p>
            </div>
          ) : (
            <p className="text-warning/80 text-[length:var(--font-size-body)]">
              <Trans>Too many requests. Please try again in a moment.</Trans>
            </p>
          )}
        </div>
      )
    }

    // Context-window overflow — retrying won't help; guide the user to shrink the
    // request rather than show a generic error.
    if (isContextOverflowError(error)) {
      return (
        <div className="px-4 py-3 rounded-2xl bg-warning/10 mr-auto w-full mt-2">
          <p className="text-warning/80 text-[length:var(--font-size-body)]">
            <Trans>
              This conversation is too large for the model&apos;s context window. Start a new chat, remove some
              attachments, or switch to a model with a larger context window.
            </Trans>
          </p>
        </div>
      )
    }

    // Show spinner only when a retry is actively in progress (retryCount > 0).
    // retryCount === 0 means either stale error (page refresh) or fresh error
    // before onFinish has scheduled a retry — in both cases show the Retry button.
    if (retryCount > 0 && !retriesExhausted) {
      return (
        <div className="px-4 py-3 rounded-2xl bg-warning/10 mr-auto w-full mt-2">
          <div className="flex items-center gap-2">
            <Loader2 className="size-[var(--icon-size-sm)] text-warning animate-spin" />
            <p className="text-warning/80 text-[length:var(--font-size-body)]">
              {runInProgress ? (
                <Trans>
                  The agent is still finishing your previous message. Trying again ({retryCount}/{maxRetries})…
                </Trans>
              ) : (
                <Trans>
                  Something went wrong. Retrying ({retryCount}/{maxRetries})…
                </Trans>
              )}
            </p>
          </div>
        </div>
      )
    }

    const offersTurnOffTools =
      Boolean(onTurnOffTools) && (isToolSupportRejectionError(error) || isContextWindowTooSmallError(error))

    return (
      <div className="px-4 py-3 rounded-2xl bg-destructive/10 mr-auto w-full mt-2">
        <div className="flex items-center justify-between gap-2 min-h-[var(--touch-height-sm)]">
          <p className="text-destructive/80 text-[length:var(--font-size-body)]">
            {deliveryExhausted ? (
              <Trans>This model couldn&apos;t read the attached file. Try a different model.</Trans>
            ) : (
              i18n._(getFinalChatErrorMessage(error))
            )}
          </p>
          <div className="flex shrink-0 items-center gap-2">
            {offersTurnOffTools && (
              <button
                type="button"
                onClick={onTurnOffTools}
                disabled={isTurningOffTools}
                className="cursor-pointer text-[length:var(--font-size-body)] font-medium text-destructive/90 bg-destructive/10 hover:bg-destructive/15 px-3 py-1 rounded-lg disabled:cursor-default disabled:opacity-60"
              >
                <Trans>Turn off tools and retry</Trans>
              </button>
            )}
            {/* No Retry when re-running identical input fails identically: delivery is
                exhausted (the message directs the user to switch models), or the model
                rejects tools (the button above fixes that). */}
            {onRetry && !deliveryExhausted && !offersTurnOffTools && (
              <button
                type="button"
                onClick={onRetry}
                className="cursor-pointer text-[length:var(--font-size-body)] font-medium text-destructive/90 bg-destructive/10 hover:bg-destructive/15 px-3 py-1 rounded-xl"
              >
                <Trans>Retry</Trans>
              </button>
            )}
          </div>
        </div>
      </div>
    )
  },
)
