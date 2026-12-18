/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ReactNode } from 'react'

import { DetailPageScope } from '@/components/detail-presentation'

type SettingsDrillInProps = {
  /** The section the item belongs to, named by the item page's back link (e.g. "Models"). */
  backLabel: string
  /** The open item's `DetailPanel`, or null to show the list. */
  detail: ReactNode
  /** The section's list. */
  children: ReactNode
}

/**
 * A Settings section's list, or — while an item is open — that item as a page in the list's place.
 * The item's `DetailPanel` draws itself as a page here, so the section needs no page-specific markup;
 * its own close handler is what the page's back link calls.
 */
export const SettingsDrillIn = ({ backLabel, detail, children }: SettingsDrillInProps) =>
  detail ? (
    // The Settings modal reads this slot to hand its phone back button over to the item page's own.
    <div data-slot="settings-detail-page" className="relative flex h-full min-w-0 flex-1 flex-col">
      <DetailPageScope backLabel={backLabel}>{detail}</DetailPageScope>
    </div>
  ) : (
    children
  )
