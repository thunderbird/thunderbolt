/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'

/**
 * Pure model behind the retention prototypes. Nothing is stored, synced, or
 * deleted. Dates are pinned to 14 Dec 2026 so recordings do not drift.
 */

export const prototypeAnchor = new Date(2026, 11, 14)

export const durations = ['7d', '30d', '3mo'] as const
export type Duration = (typeof durations)[number]

/** How long one chat is kept. `incognito` is never saved to the account or synced. */
export type Retention = 'keep' | Duration | 'incognito'
export type RetentionKind = 'keep' | 'auto' | 'incognito'

/**
 * What an organization enforces.
 * - `none`: members choose freely.
 * - `max30d`: members may choose anything that deletes within 30 days.
 * - `fixed30d`: every chat auto-deletes after 30 days, no choice.
 * - `incognito`: every chat is incognito, no choice.
 */
export type OrgPolicy = 'none' | 'max30d' | 'fixed30d' | 'incognito'

/** Where a chat's starting retention comes from when the member has not overridden it. */
export type DefaultSource = 'account' | 'project'

export const durationLabels: Record<Duration, MessageDescriptor> = {
  '7d': msg`7 days`,
  '30d': msg`30 days`,
  '3mo': msg`3 months`,
}

export const isDuration = (value: string): value is Duration => (durations as readonly string[]).includes(value)

/** Collapses the five retention values into the three options the picker shows. */
export const kindOf = (retention: Retention): RetentionKind => (isDuration(retention) ? 'auto' : retention)

const addDays = (date: Date, days: number): Date => {
  const next = new Date(date)
  next.setDate(next.getDate() + days)
  return next
}

const addMonths = (date: Date, months: number): Date => {
  const next = new Date(date)
  next.setMonth(next.getMonth() + months)
  return next
}

/** The date an auto-deleting chat is removed, counted from its last message (the pinned anchor). */
export const deletionDate = (duration: Duration): Date => {
  if (duration === '7d') {
    return addDays(prototypeAnchor, 7)
  }
  if (duration === '30d') {
    return addDays(prototypeAnchor, 30)
  }
  return addMonths(prototypeAnchor, 3)
}

/** True when the organization leaves no choice, so the controls only explain the rule. */
export const isLocked = (policy: OrgPolicy): boolean => policy === 'fixed30d' || policy === 'incognito'

/** Whether a retention value is allowed under an organization policy. */
export const isAllowed = (retention: Retention, policy: OrgPolicy): boolean => {
  if (policy === 'none') {
    return true
  }
  if (policy === 'max30d') {
    return retention === '7d' || retention === '30d' || retention === 'incognito'
  }
  if (policy === 'fixed30d') {
    return retention === '30d'
  }
  return retention === 'incognito'
}

/** The value a policy forces, or falls back to when the member's choice is not allowed. */
export const policyFallback = (policy: OrgPolicy): Retention => (policy === 'incognito' ? 'incognito' : '30d')

/** The retention that actually applies: the member's value if the policy allows it, otherwise the policy's. */
export const effectiveRetention = (retention: Retention, policy: OrgPolicy): Retention =>
  isAllowed(retention, policy) ? retention : policyFallback(policy)
