/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Settings2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Switch } from '@/components/ui/switch'
import { useAdminOrgPolicies } from '../../api/use-admin-org-policies'
import { InlineError } from '../../components/inline-error'

/** The org's model policy: whether members may add their own models. It hides member UI only. */
export const OrgModelPolicy = () => {
  const { t } = useLingui()
  const { policies, update } = useAdminOrgPolicies()

  return (
    <Popover>
      <PopoverTrigger asChild>
        {/* On phones the list body reaches up under the header, over this in-flow button. */}
        <Button variant="ghost" size="icon" className="relative z-10" aria-label={t`Model settings`}>
          <Settings2 />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="flex w-80 flex-col gap-5">
        <div className="flex items-start justify-between gap-4">
          <div className="flex flex-col gap-1">
            <Label htmlFor="allow-personal-models">
              <Trans>Allow personal models</Trans>
            </Label>
            <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
              <Trans>Members can add their own models and keys.</Trans>
            </p>
          </div>
          <Switch
            id="allow-personal-models"
            checked={policies.data?.personal_models_allowed ?? false}
            disabled={!policies.data || update.isPending}
            onCheckedChange={(checked) => update.mutate({ personal_models_allowed: checked })}
          />
        </div>
        <InlineError error={policies.error ?? update.error} />
      </PopoverContent>
    </Popover>
  )
}
