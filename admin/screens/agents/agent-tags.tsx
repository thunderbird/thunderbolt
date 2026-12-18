/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans } from '@lingui/react/macro'

/** A wrapped row of plain tags, or "None". */
export const AgentTags = ({ items }: { items: string[] }) =>
  items.length ? (
    <div className="flex flex-wrap gap-1.5">
      {items.map((item, index) => (
        // Two modes or models can share a name.
        <span key={`${index}:${item}`} className="rounded-md bg-muted px-2 py-1 text-[length:var(--font-size-sm)]">
          {item}
        </span>
      ))}
    </div>
  ) : (
    <span className="text-[length:var(--font-size-sm)] text-muted-foreground">
      <Trans>None</Trans>
    </span>
  )
