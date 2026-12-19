/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The pending approval prompt for an unknown remote MCP peer. One prompt at a time;
 * the dialog reads it through `useSyncExternalStore`. No SDK imports: the dialog in
 * the entry chunk imports this module.
 */

export type ApprovalResult = 'allowed' | 'denied' | 'busy'

/** Schedules `callback` after `ms` and returns a cancel function. */
export type SetTimer = (callback: () => void, ms: number) => () => void

export const approvalTimeoutMs = 60_000

/** After an explicit Deny, that NodeId is refused without a prompt for this long. */
export const denyCooldownMs = 60_000

const deniedUntil = new Map<string, number>()

/** Forget past denials; called when the listener starts. */
export const resetDenyCooldown = () => deniedUntil.clear()

type Pending = { nodeId: string; result: Promise<ApprovalResult>; resolve: (result: ApprovalResult) => void }

let pending: Pending | null = null
const listeners = new Set<() => void>()

const notify = () => listeners.forEach((listener) => listener())

const defaultSetTimer: SetTimer = (callback, ms) => {
  const id = setTimeout(callback, ms)
  return () => clearTimeout(id)
}

/** Subscribe to pending-approval changes (for `useSyncExternalStore`). */
export const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** The NodeId awaiting a decision, or null. */
export const getPendingApproval = (): string | null => pending?.nodeId ?? null

/** Resolve the pending prompt with the user's decision. No-op unless `nodeId` is the prompt the user saw. */
export const answerApproval = (nodeId: string, allowed: boolean) => {
  if (pending?.nodeId !== nodeId) {
    return
  }
  if (!allowed) {
    const now = Date.now()
    deniedUntil.forEach((until, id) => until <= now && deniedUntil.delete(id))
    deniedUntil.set(pending.nodeId, Date.now() + denyCooldownMs)
  }
  pending.resolve(allowed ? 'allowed' : 'denied')
}

/**
 * Ask the user to approve `nodeId`. The same NodeId shares the pending prompt, a different
 * NodeId while one is pending gets `busy`, and a timeout or abort is `denied`. A NodeId the user
 * just denied gets `denied` without a prompt until its cooldown ends.
 */
export const requestApproval = (
  nodeId: string,
  signal: AbortSignal,
  setTimer: SetTimer = defaultSetTimer,
): Promise<ApprovalResult> => {
  if (pending) {
    return pending.nodeId === nodeId ? pending.result : Promise.resolve('busy')
  }
  if (signal.aborted || (deniedUntil.get(nodeId) ?? 0) > Date.now()) {
    return Promise.resolve('denied')
  }
  const { promise: result, resolve } = Promise.withResolvers<ApprovalResult>()
  const cancelTimer = setTimer(() => settle('denied'), approvalTimeoutMs)
  const onAbort = () => settle('denied')
  signal.addEventListener('abort', onAbort, { once: true })
  const settle = (value: ApprovalResult) => {
    cancelTimer()
    signal.removeEventListener('abort', onAbort)
    pending = null
    notify()
    resolve(value)
  }
  pending = { nodeId, result, resolve: settle }
  notify()
  return result
}
