/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useFormatters } from '@/i18n/use-formatters'
import { cn } from '@/lib/utils'
import type { UsageReport, UsageSourceSummary } from '@shared/admin-api'
import { sourceColorOf } from './daily-cost-chart'
import { formatUsageCost } from './usage-cost'

const sourceKindLabels = {
  agent: msg`Agent`,
  model: msg`Model`,
} satisfies Record<UsageSourceSummary['kind'], MessageDescriptor>

/**
 * Turns, tokens and cost per agent and model, each marked with its chart color, over the report's totals. A phone
 * leaves the token columns out, so Cost stays in view.
 */
export const UsageSourceTable = ({ report }: { report: UsageReport }) => {
  const { i18n } = useLingui()
  const formatters = useFormatters()
  const { sources, totals } = report
  if (sources.length === 0) {
    return (
      <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
        <Trans>No agent or model was used in this period.</Trans>
      </p>
    )
  }
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>
            <Trans>Agent or model</Trans>
          </TableHead>
          <TableHead className="text-right">
            <Trans>Turns</Trans>
          </TableHead>
          <TableHead className="text-right max-md:hidden">
            <Trans>Input tokens</Trans>
          </TableHead>
          <TableHead className="text-right max-md:hidden">
            <Trans>Output tokens</Trans>
          </TableHead>
          <TableHead className="text-right">
            <Trans>Cost</Trans>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {sources.map((source, index) => (
          <TableRow key={source.key}>
            <TableCell className="max-md:whitespace-normal">
              <span className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2">
                <span aria-hidden className={cn('size-2.5 shrink-0 rounded-sm', sourceColorOf(index))} />
                <span className="font-medium">{source.name}</span>
                <span className="col-start-2 text-[length:var(--font-size-xs)] text-muted-foreground">
                  {i18n._(sourceKindLabels[source.kind])}
                </span>
              </span>
            </TableCell>
            <TableCell className="text-right tabular-nums">{formatters.number(source.turns)}</TableCell>
            <TableCell className="text-right tabular-nums max-md:hidden">
              {formatters.compactNumber(source.inputTokens)}
            </TableCell>
            <TableCell className="text-right tabular-nums max-md:hidden">
              {formatters.compactNumber(source.outputTokens)}
            </TableCell>
            <TableCell className="text-right tabular-nums">{formatUsageCost(formatters, source.costNanoUsd)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
      <TableFooter className="font-semibold">
        <TableRow>
          <TableCell>
            <Trans>Total</Trans>
          </TableCell>
          <TableCell className="text-right tabular-nums">{formatters.number(totals.turns)}</TableCell>
          <TableCell className="text-right tabular-nums max-md:hidden">
            {formatters.compactNumber(totals.inputTokens)}
          </TableCell>
          <TableCell className="text-right tabular-nums max-md:hidden">
            {formatters.compactNumber(totals.outputTokens)}
          </TableCell>
          <TableCell className="text-right tabular-nums">{formatUsageCost(formatters, totals.costNanoUsd)}</TableCell>
        </TableRow>
      </TableFooter>
    </Table>
  )
}
