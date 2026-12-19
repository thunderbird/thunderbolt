/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans } from '@lingui/react/macro'
import { browserController } from './browser-controller'
import { useAgentControl } from './use-agent-control'

/** Keep native browser automation visible and let the user stop queued input. */
export const BrowserAgentStatus = ({ tabId }: { tabId: string }) => {
  const control = useAgentControl(tabId)
  if (control === 'idle') {
    return null
  }
  const paused = control === 'paused'
  return (
    <div
      className="flex shrink-0 items-center justify-between gap-2 border-b bg-muted/40 px-3 py-1.5 text-xs"
      role="status"
    >
      <span>{paused ? <Trans>Browser control paused</Trans> : <Trans>Agent is using this tab</Trans>}</span>
      <button
        type="button"
        className="cursor-pointer rounded-xl px-2 py-1 font-medium hover:bg-muted"
        onClick={paused ? browserController.resume : browserController.stop}
      >
        {paused ? <Trans>Resume</Trans> : <Trans>Stop control</Trans>}
      </button>
    </div>
  )
}
