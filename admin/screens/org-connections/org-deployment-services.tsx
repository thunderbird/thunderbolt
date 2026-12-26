/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans } from '@lingui/react/macro'
import { DetailDivider, DetailSectionTitle } from '@/components/detail-panel'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { InlineError } from '../../components/inline-error'
import { useOrgDeploymentServices } from './use-org-deployment-services'

/**
 * The Haystack connection's services, one switch each, laid out as the built-in models' switches are.
 * Nothing renders until the list arrives, so no switch shows on before its state is known. A service
 * `ENABLED_AGENTS` hides has its switch off and locked.
 */
export const OrgDeploymentServices = () => {
  const { list, toggle } = useOrgDeploymentServices()
  if (!list.data) {
    return <InlineError error={list.error} />
  }
  return (
    <>
      <DetailDivider />
      <div className="flex shrink-0 flex-col gap-2">
        <DetailSectionTitle>
          <Trans>Services</Trans>
        </DetailSectionTitle>
        {list.data.length === 0 ? (
          <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
            <Trans>This deployment has no services.</Trans>
          </p>
        ) : (
          <ul className="flex flex-col gap-4">
            {list.data.map((service) => (
              <li key={service.id} className="flex items-start justify-between gap-4">
                <div className="flex min-w-0 flex-col gap-1">
                  <Label htmlFor={`service-${service.id}`}>{service.name}</Label>
                  {service.description && (
                    <p className="text-[length:var(--font-size-sm)] text-muted-foreground">{service.description}</p>
                  )}
                  {!service.allowedByEnv && (
                    <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
                      <Trans>
                        Hidden by the deployment's <code>ENABLED_AGENTS</code>.
                      </Trans>
                    </p>
                  )}
                </div>
                {/* Members can't reach one ENABLED_AGENTS hides, whatever its switch says, so it reads off. */}
                <Switch
                  id={`service-${service.id}`}
                  checked={service.enabled && service.allowedByEnv}
                  disabled={!service.allowedByEnv || toggle.isPending}
                  onCheckedChange={(enabled) => toggle.mutate({ id: service.id, enabled })}
                />
              </li>
            ))}
          </ul>
        )}
        <InlineError error={toggle.error} />
      </div>
    </>
  )
}
