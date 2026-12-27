/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans } from '@lingui/react/macro'

/** Marks something the member's organization provides, in the style of the slash menu's agent-command badge. */
export const OrganizationBadge = () => (
  <span className="shrink-0 rounded-sm border border-border px-1 py-px text-[length:var(--font-size-xs)] text-muted-foreground">
    <Trans>Organization</Trans>
  </span>
)
