/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { DetailField } from '@/components/settings/detail-field'
import { Button } from '@/components/ui/button'
import { useFormatters } from '@/i18n/use-formatters'
import type { AdminOrgAgent } from '@shared/org-agents'
import { InlineError } from '../../components/inline-error'
import type { AgentEditorState } from './use-agent-editor-state'

/** What the agent said about itself when it was last checked, and "Check again". */
export const AgentEndpoint = ({ agent, probe }: { agent: AdminOrgAgent; probe: AgentEditorState['probe'] }) => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const checkedAt = agent.capabilitiesProbedAt ? formatters.relativeTime(agent.capabilitiesProbedAt) : ''
  const info = agent.capabilities?.agentInfo
  const name = info?.title ?? info?.name
  const version = info?.version
  return (
    <DetailField label={<Trans>From ACP server</Trans>}>
      {name && (
        <p>
          {version ? (
            <Trans>
              {name} · version {version}
            </Trans>
          ) : (
            name
          )}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-[length:var(--font-size-sm)] text-muted-foreground" role="status">
          {agent.capabilitiesProbedAt ? <Trans>Checked {checkedAt}</Trans> : <Trans>Not checked yet</Trans>}
        </span>
        <Button
          type="button"
          variant="secondary"
          onClick={() => probe.mutate(agent.id)}
          isLoading={probe.isPending}
          loadingLabel={t`Checking…`}
        >
          <Trans>Check again</Trans>
        </Button>
      </div>
      <InlineError error={probe.error} />
    </DetailField>
  )
}
