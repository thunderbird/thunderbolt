/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { msg } from '@lingui/core/macro'
import { i18n } from '@/i18n'
import type { RequestPermissionResponse } from '@agentclientprotocol/sdk'
import { useChatStore } from '@/chats/chat-store'
import { getIdentitySignal } from '@/lib/identity-lifetime'
import type { ComputerOperation } from './connection'

export const nocaApprovalAgentId = 'local-noca-computer-use'
const timeoutMs = 60_000

export type ComputerApprovalOperation =
  | ComputerOperation
  | { kind: 'find_and_inspect'; app_name: string; app_level?: boolean }

export type ComputerApprovalOutcome = 'allowed' | 'declined' | 'busy' | 'unavailable'

/** Localize the complete operation description before it reaches the permission dialog. */
const operationLabel = (operation: ComputerApprovalOperation): string => {
  switch (operation.kind) {
    case 'windows':
      return i18n._(msg`Find windows`)
    case 'snapshot':
      return i18n._(msg`Read accessibility outline`)
    case 'screenshot':
      return i18n._(msg`Capture screenshot`)
    case 'revalidate_snapshot':
      return i18n._(msg`Revalidate accessibility target`)
    case 'press':
      return i18n._(msg`Press accessibility control`)
    case 'set_text':
      return i18n._(msg`Replace text`)
    case 'click':
      return i18n._(msg`Click screenshot location`)
    case 'scroll':
      return i18n._(msg`Scroll`)
    case 'type_text':
      return i18n._(msg`Type text`)
    case 'key':
      return i18n._(msg`Press key`)
    case 'find_and_inspect':
      return i18n._(msg`Find and inspect window`)
  }
}

/** Format full, independently translatable sentences, including every additional authorized read. */
const approvalTitle = (operation: ComputerApprovalOperation, origin: string, targetLabel?: string): string => {
  const label = operationLabel(operation)
  const title = targetLabel
    ? i18n._(
        msg`Local computer use (${origin}): ${label} in ${targetLabel}. The observation or action result may be sent to your selected AI model and stored in this chat.`,
      )
    : i18n._(
        msg`Local computer use (${origin}): ${label}. The observation or action result may be sent to your selected AI model and stored in this chat.`,
      )
  const notices: string[] = []
  if (operation.kind === 'press' || operation.kind === 'set_text') {
    notices.push(
      i18n._(
        msg`If needed, Thunderbolt will reread this same window locally to verify the unchanged target before acting.`,
      ),
    )
  }
  if (operation.kind === 'find_and_inspect') {
    const appName = operation.app_name
    notices.push(
      operation.app_level
        ? i18n._(
            msg`Find windows of "${appName}" for an app-level operation. Read one matching root if it is the sole match, uniquely active or focused, or shares a process and exact bounds with the other matches. This does not identify a particular tab or document. Only the selected root will be inspected.`,
          )
        : i18n._(
            msg`Find windows of "${appName}" and read the accessibility outline only if exactly one matching window is present. Only matching results will be sent to the model.`,
          ),
    )
  } else if (operation.kind === 'press') {
    notices.push(
      i18n._(msg`After pressing, Thunderbolt will read the same window again so the model can check the effect.`),
    )
  }
  return [title, ...notices].join(' ')
}

/** One-shot, chat-scoped consent. Never inherit an ACP or mini-app remembered allowance. */
export const requestComputerApproval = (
  chatThreadId: string,
  operation: ComputerApprovalOperation,
  origin: string,
  signal?: AbortSignal,
  targetLabel?: string,
): Promise<ComputerApprovalOutcome> =>
  requestLocalApproval(
    chatThreadId,
    nocaApprovalAgentId,
    approvalTitle(operation, origin, targetLabel),
    operation,
    signal,
  )

/** Shared one-shot local-tool consent; a busy dialog never dispatches another operation. */
export const requestLocalApproval = (
  chatThreadId: string,
  agentId: string,
  title: string,
  rawInput: object,
  signal?: AbortSignal,
): Promise<ComputerApprovalOutcome> => {
  const abort = AbortSignal.any([getIdentitySignal(), ...(signal ? [signal] : [])])
  const session = useChatStore.getState().sessions.get(chatThreadId)
  if (abort.aborted || !session) {
    return Promise.resolve('unavailable')
  }
  if (session.pendingPermission) {
    return Promise.resolve('busy')
  }
  return new Promise<ComputerApprovalOutcome>((resolve) => {
    const requestId = crypto.randomUUID()
    const settle = (response: RequestPermissionResponse) => {
      clearTimeout(timer)
      abort.removeEventListener('abort', onAbort)
      const current = useChatStore.getState().sessions.get(chatThreadId)?.pendingPermission
      if (current?.requestId === requestId) {
        useChatStore.getState().setPendingPermission(chatThreadId, null)
      }
      if (abort.aborted || response.outcome.outcome !== 'selected') {
        resolve('unavailable')
      } else {
        resolve(
          response.outcome.optionId === 'allow'
            ? 'allowed'
            : response.outcome.optionId === 'deny'
              ? 'declined'
              : 'unavailable',
        )
      }
    }
    const onAbort = () => settle({ outcome: { outcome: 'cancelled' } })
    const timer = setTimeout(onAbort, timeoutMs)
    abort.addEventListener('abort', onAbort, { once: true })
    useChatStore.getState().setPendingPermission(chatThreadId, {
      agentId,
      requestId,
      allowRemembered: false,
      request: {
        sessionId: chatThreadId,
        options: [
          { optionId: 'allow', name: i18n._(msg`Allow once`), kind: 'allow_once' },
          { optionId: 'deny', name: i18n._(msg`Decline`), kind: 'reject_once' },
        ],
        toolCall: {
          toolCallId: requestId,
          title,
          kind: 'other',
          status: 'pending',
          rawInput,
        },
      },
      resolve: settle,
    })
  })
}
