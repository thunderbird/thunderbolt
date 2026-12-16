/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { Cloud, MessageCircleDashed, Timer, type LucideIcon } from 'lucide-react'

import type { RetentionKind } from './retention-model'

/** Shared copy and icons so every surface describes the three options the same way. */

export const retentionTitle = msg`Session retention`

export type KindCopy = { icon: LucideIcon; title: MessageDescriptor; description: MessageDescriptor }

export const kindCopy: Record<RetentionKind, KindCopy> = {
  keep: {
    icon: Cloud,
    title: msg`Keep`,
    description: msg`Saved to your account and synced to your devices.`,
  },
  auto: {
    icon: Timer,
    title: msg`Auto-delete`,
    description: msg`Deleted from your account and devices after a set time.`,
  },
  incognito: {
    icon: MessageCircleDashed,
    title: msg`Incognito`,
    description: msg`Not saved or synced. Gone when you leave this session.`,
  },
}

export const kindOrder: readonly RetentionKind[] = ['keep', 'auto', 'incognito']

export const offlineDevicesNote = msg`Devices that are offline delete their copy the next time they connect.`
export const sideEffectsNote = msg`Memories made from this session, and anything already sent to your model provider, aren’t deleted.`

export const orgSetLabel = msg`Set by your organization`
export const orgCapNote = msg`Your organization deletes sessions within 30 days.`
export const notAllowedLabel = msg`Not allowed by your organization`
export const incognitoNewOnlyHint = msg`Only new sessions can go incognito.`
