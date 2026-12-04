/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Globe, Plus, X } from 'lucide-react'
import type { ActiveTab } from './page-context'

type PageChipProps = { tab: ActiveTab; included: boolean; onToggle: () => void }

/** Shows which page the next question will include, and lets the user leave it out. */
export const PageChip = ({ tab, included, onToggle }: PageChipProps) => (
  <div className="flex px-1">
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={included}
      title={included ? `Don’t include ${tab.title}` : `Include ${tab.title}`}
      className={
        included
          ? 'group flex max-w-full items-center gap-1.5 rounded-lg border border-border bg-background px-2 py-1 text-xs transition-colors hover:bg-accent'
          : 'flex max-w-full items-center gap-1.5 rounded-lg border border-dashed border-border px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground'
      }
    >
      {included ? (
        <>
          {tab.favIconUrl ? (
            <img src={tab.favIconUrl} alt="" className="size-3.5 shrink-0 rounded-sm" />
          ) : (
            <Globe className="size-3.5 shrink-0" />
          )}
          <span className="truncate">{tab.title}</span>
          <X className="size-3 shrink-0 text-muted-foreground group-hover:text-foreground" />
        </>
      ) : (
        <>
          <Plus className="size-3.5 shrink-0" />
          <span className="truncate">Include this page</span>
        </>
      )}
    </button>
  </div>
)
