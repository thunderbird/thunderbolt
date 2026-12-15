/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans } from '@lingui/react/macro'
import { Button } from '@/components/ui/button'
import { responseHeadingId } from './latest-response'

type GoToLatestResponseButtonProps = {
  messageId: string
}

/**
 * A skip link to the newest response, placed just before the composer so
 * Shift+Tab from the text box reaches it. Visually hidden until it has focus.
 * Focus moves only when the user activates it, never on its own. Shown at the
 * composer's left edge so it never covers the centred scroll-to-bottom button.
 */
export const GoToLatestResponseButton = ({ messageId }: GoToLatestResponseButtonProps) => (
  <div className="sr-only focus-within:not-sr-only focus-within:absolute focus-within:bottom-full focus-within:left-0 focus-within:z-20 focus-within:mb-2">
    <Button
      variant="outline"
      size="sm"
      // Opaque in dark mode too: the outline variant's translucent fill lets the reply behind show through.
      className="shadow-md dark:bg-card dark:hover:bg-accent"
      onClick={() => document.getElementById(responseHeadingId(messageId))?.focus()}
    >
      <Trans>Go to latest response</Trans>
    </Button>
  </div>
)
