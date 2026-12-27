/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans } from '@lingui/react/macro'
import { DetailDivider } from '@/components/detail-panel'
import { DetailField } from '@/components/settings/detail-field'
import type { AdminOrgAgent, OrgAgentCategory } from '@shared/org-agents'
import { AgentEndpoint } from './agent-endpoint'
import { AgentTags } from './agent-tags'
import type { AgentEditorState } from './use-agent-editor-state'

/** What the saved agent reported when it was last checked: the parts ACP has a source for. */
export const AgentCapabilities = ({
  agent,
  category,
  probe,
}: {
  agent: AdminOrgAgent
  /** The draft's category, so the sentence follows an unsaved change. */
  category: OrgAgentCategory
  probe: AgentEditorState['probe']
}) => {
  const capabilities = agent.capabilities
  return (
    <>
      {capabilities ? (
        <>
          <DetailField label={<Trans>Models</Trans>}>
            <AgentTags items={capabilities.models.map((model) => model.name)} />
          </DetailField>
          {(capabilities.promptCapabilities.image ||
            capabilities.promptCapabilities.audio ||
            capabilities.loadSession ||
            capabilities.resume) && (
            <DetailField label={<Trans>Accepts</Trans>}>
              {capabilities.promptCapabilities.image && (
                <p>
                  <Trans>Accepts images</Trans>
                </p>
              )}
              {capabilities.promptCapabilities.audio && (
                <p>
                  <Trans>Accepts audio</Trans>
                </p>
              )}
              {(capabilities.loadSession || capabilities.resume) && (
                <p>
                  <Trans>Remembers context across a session</Trans>
                </p>
              )}
            </DetailField>
          )}
          <DetailField label={<Trans>Available modes</Trans>}>
            <AgentTags items={capabilities.modes.map((mode) => mode.name)} />
          </DetailField>
        </>
      ) : (
        <p className="text-muted-foreground">
          <Trans>Not checked yet</Trans>
        </p>
      )}
      <DetailField label={<Trans>Skills</Trans>}>
        <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
          {category === 'extensible' ? (
            <Trans>Members' enabled library skills are available to this agent.</Trans>
          ) : (
            <Trans>Runs only what it came with. Members' library skills are not shared with it.</Trans>
          )}
        </p>
      </DetailField>
      <DetailDivider />
      <AgentEndpoint agent={agent} probe={probe} />
    </>
  )
}
