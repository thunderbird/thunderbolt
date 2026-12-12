/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans } from '@lingui/react/macro'
import { DetailDivider, DetailSectionTitle } from '@/components/detail-panel'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { InlineError } from '../../components/inline-error'
import { OrgPipelinePrices } from './org-pipeline-prices'
import { useOrgDeploymentPipelines } from './use-org-deployment-pipelines'

/**
 * The Haystack connection's pipelines, one switch and one price each, laid out as the built-in models' switches are.
 * Nothing renders until the list arrives, so no switch shows on before its state is known. A pipeline
 * `ENABLED_AGENTS` hides has its switch off and locked.
 */
export const OrgDeploymentPipelines = () => {
  const { list, toggle } = useOrgDeploymentPipelines()
  if (!list.data) {
    return <InlineError error={list.error} />
  }
  return (
    <>
      <DetailDivider />
      <div className="flex shrink-0 flex-col gap-2">
        <DetailSectionTitle>
          <Trans>Pipelines</Trans>
        </DetailSectionTitle>
        {list.data.length === 0 ? (
          <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
            <Trans>This deployment has no pipelines.</Trans>
          </p>
        ) : (
          <ul className="flex flex-col gap-4">
            {list.data.map((pipeline) => (
              <li key={pipeline.id} className="flex flex-col gap-3">
                <div className="flex items-start justify-between gap-4">
                  <div className="flex min-w-0 flex-col gap-1">
                    <Label htmlFor={`pipeline-${pipeline.id}`}>{pipeline.name}</Label>
                    {pipeline.description && (
                      <p className="text-[length:var(--font-size-sm)] text-muted-foreground">{pipeline.description}</p>
                    )}
                    {!pipeline.allowedByEnv && (
                      <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
                        <Trans>
                          Hidden by the deployment's <code>ENABLED_AGENTS</code>.
                        </Trans>
                      </p>
                    )}
                  </div>
                  {/* Members can't reach one ENABLED_AGENTS hides, whatever its switch says, so it reads off. */}
                  <Switch
                    id={`pipeline-${pipeline.id}`}
                    checked={pipeline.enabled && pipeline.allowedByEnv}
                    disabled={!pipeline.allowedByEnv || toggle.isPending}
                    onCheckedChange={(enabled) => toggle.mutate({ id: pipeline.id, enabled })}
                  />
                </div>
                <OrgPipelinePrices pipeline={pipeline} />
              </li>
            ))}
          </ul>
        )}
        <InlineError error={toggle.error} />
      </div>
    </>
  )
}
