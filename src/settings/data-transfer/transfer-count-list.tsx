/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** One row of a count list: a label and its value, already formatted. */
export type TransferCount = { label: string; value: string }

/**
 * Label and value rows in a bordered card: what an import will write before it runs, and what a transfer wrote after.
 * Both steps share it so the preview's numbers line up with the result's.
 */
export const TransferCountList = ({ counts }: { counts: readonly TransferCount[] }) => (
  <dl className="flex flex-col gap-1 rounded-xl border border-border px-4 py-3 text-left text-sm">
    {counts.map(({ label, value }, index) => (
      // Two translated labels can read the same, so the position keys the row.
      <div key={index} className="flex items-baseline justify-between gap-4">
        <dt className="shrink-0 text-muted-foreground">{label}</dt>
        <dd className="min-w-0 truncate font-medium tabular-nums">{value}</dd>
      </div>
    ))}
  </dl>
)
