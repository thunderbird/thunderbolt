/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { Button } from '@/components/ui/button'
import { ArrowLeft, ArrowRight, RotateCw, X } from 'lucide-react'
import type { PreviewNavigation, PreviewTab } from './preview-tabs'

type PreviewNavigationButtonsProps = {
  tab: PreviewTab
  onNavigate: (action: PreviewNavigation) => void
}

/** Back, Forward, and Reload (Stop while the page loads) for the active tab, as in a browser's toolbar. */
export const PreviewNavigationButtons = ({ tab, onNavigate }: PreviewNavigationButtonsProps) => {
  const { t } = useLingui()
  const backLabel = t`Back`
  const forwardLabel = t`Forward`
  const reloadLabel = t`Reload`
  const stopLabel = t`Stop loading`

  return (
    <div className="flex shrink-0 items-center">
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={backLabel}
        title={backLabel}
        disabled={!tab.canGoBack}
        onClick={() => onNavigate('back')}
      >
        <ArrowLeft />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={forwardLabel}
        title={forwardLabel}
        disabled={!tab.canGoForward}
        onClick={() => onNavigate('forward')}
      >
        <ArrowRight />
      </Button>
      {tab.loading ? (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={stopLabel}
          title={stopLabel}
          onClick={() => onNavigate('stop')}
        >
          <X />
        </Button>
      ) : (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={reloadLabel}
          title={reloadLabel}
          disabled={!tab.url}
          onClick={() => onNavigate('reload')}
        >
          <RotateCw />
        </Button>
      )}
    </div>
  )
}
