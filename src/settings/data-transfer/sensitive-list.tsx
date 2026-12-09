/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { OriginSummary, SensitiveSummary } from '@/dal/sensitive-summary'
import { useFormatters } from '@/i18n/use-formatters'
import { plural } from '@lingui/core/macro'
import { Trans } from '@lingui/react/macro'

/** How many origins the list names; the rest are counted. */
const shownOriginCount = 5

/** The lines for what a full backup changes about how the app connects to services, one per kind it holds. */
export const SensitiveList = ({ sensitive }: { sensitive: SensitiveSummary }) => {
  const formatters = useFormatters()
  /** The first few origins, then how many others. */
  const originList = ({ origins }: OriginSummary) => {
    const others = origins.length - shownOriginCount
    return formatters.list(
      others > 0
        ? [...origins.slice(0, shownOriginCount), plural(others, { one: '# other', other: '# others' })]
        : origins,
    )
  }
  const mcpOrigins = originList(sensitive.mcpServers)
  const modelOrigins = originList(sensitive.modelsWithOwnUrl)
  const items = [
    sensitive.mcpServers.count > 0 &&
      plural(sensitive.mcpServers.count, { one: `# MCP server: ${mcpOrigins}`, other: `# MCP servers: ${mcpOrigins}` }),
    sensitive.modelsWithOwnUrl.count > 0 &&
      plural(sensitive.modelsWithOwnUrl.count, {
        one: `# model with its own address: ${modelOrigins}`,
        other: `# models with their own address: ${modelOrigins}`,
      }),
    sensitive.providerConnections > 0 &&
      plural(sensitive.providerConnections, { one: '# provider connection', other: '# provider connections' }),
    sensitive.agents > 0 && plural(sensitive.agents, { one: '# agent', other: '# agents' }),
    sensitive.secrets > 0 &&
      plural(sensitive.secrets, { one: '# saved API key or token', other: '# saved API keys or tokens' }),
  ].filter((item): item is string => typeof item === 'string')

  return (
    <div className="text-sm text-muted-foreground">
      <p>
        <Trans>It also changes how the app connects to services:</Trans>
      </p>
      <ul className="mt-1 list-disc pl-5">
        {items.map((item) => (
          <li key={item} className="break-words">
            {item}
          </li>
        ))}
      </ul>
    </div>
  )
}
