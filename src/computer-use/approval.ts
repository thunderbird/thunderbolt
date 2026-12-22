/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { RequestPermissionResponse } from '@agentclientprotocol/sdk'
import { useChatStore } from '@/chats/chat-store'
import { getIdentitySignal } from '@/lib/identity-lifetime'
import type { ComputerOperation } from './connection'

export const nocaApprovalAgentId = 'local-noca-computer-use'
const timeoutMs = 60_000

export type ComputerApprovalOperation =
  | ComputerOperation
  | { kind: 'find_and_inspect'; app_name: string; app_level?: boolean }

/** One-shot, chat-scoped consent. Never inherit an ACP or mini-app remembered allowance. */
export const requestComputerApproval = (
  chatThreadId: string,
  operation: ComputerApprovalOperation,
  origin: string,
  signal?: AbortSignal,
  targetLabel?: string,
): Promise<boolean> => {
  const abort = AbortSignal.any([getIdentitySignal(), ...(signal ? [signal] : [])])
  const session = useChatStore.getState().sessions.get(chatThreadId)
  if (abort.aborted || !session || session.pendingPermission) {
    return Promise.resolve(false)
  }
  return new Promise<boolean>((resolve) => {
    const requestId = crypto.randomUUID()
    const settle = (response: RequestPermissionResponse) => {
      clearTimeout(timer)
      abort.removeEventListener('abort', onAbort)
      const current = useChatStore.getState().sessions.get(chatThreadId)?.pendingPermission
      if (current?.requestId === requestId) {
        useChatStore.getState().setPendingPermission(chatThreadId, null)
      }
      resolve(!abort.aborted && response.outcome.outcome === 'selected' && response.outcome.optionId === 'allow')
    }
    const onAbort = () => settle({ outcome: { outcome: 'cancelled' } })
    const timer = setTimeout(onAbort, timeoutMs)
    abort.addEventListener('abort', onAbort, { once: true })
    const revalidationNotice =
      operation.kind === 'press' || operation.kind === 'set_text'
        ? ' If needed, Thunderbolt will reread this same window locally to verify the unchanged target before acting.'
        : ''
    const chainNotice =
      operation.kind === 'find_and_inspect'
        ? operation.app_level
          ? ` Find windows of "${operation.app_name}" for an app-level operation. Read one matching root if it is the sole match, uniquely active/focused, or shares a process and exact bounds with the other matches. This does not identify a particular tab or document. Only the selected root will be inspected.`
          : ` Find windows of "${operation.app_name}" and read the accessibility outline only if exactly one matching window is present. Only matching results will be sent to the model.`
        : operation.kind === 'press'
          ? ' After pressing, Thunderbolt will read the same window again so the model can check the effect.'
          : ''
    useChatStore.getState().setPendingPermission(chatThreadId, {
      agentId: nocaApprovalAgentId,
      requestId,
      allowRemembered: false,
      request: {
        sessionId: chatThreadId,
        options: [
          { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'deny', name: 'Decline', kind: 'reject_once' },
        ],
        toolCall: {
          toolCallId: requestId,
          title: `Local computer use (${origin}): ${operation.kind}${targetLabel ? ` in ${targetLabel}` : ''}. The observation or action result may be sent to your selected AI model and stored in this chat.${revalidationNotice}${chainNotice}`,
          kind: 'other',
          status: 'pending',
          rawInput: operation,
        },
      },
      resolve: settle,
    })
  })
}
