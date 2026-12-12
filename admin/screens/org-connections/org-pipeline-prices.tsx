/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useId, useState } from 'react'
import type { OrgDeploymentAgent } from '@shared/org-agents'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { useFormatters } from '@/i18n/use-formatters'
import { InlineError } from '../../components/inline-error'
import { AgentPriceFields } from '../agents/agent-price-fields'
import { usePipelinePricesState } from './use-pipeline-prices-state'

/** The price form of one pipeline. It lives in the dialog's content, so it mounts afresh on the row's price at each open. */
const PipelinePricesForm = ({
  pipeline,
  idPrefix,
  onSaved,
}: {
  pipeline: OrgDeploymentAgent
  idPrefix: string
  onSaved: () => void
}) => {
  const { t } = useLingui()
  const prices = usePipelinePricesState(pipeline, onSaved)
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <Trans>Prices for {pipeline.name}</Trans>
        </DialogTitle>
        <DialogDescription>
          <Trans>USD per 1M tokens</Trans>
        </DialogDescription>
      </DialogHeader>
      <AgentPriceFields
        idPrefix={idPrefix}
        legend={t`Prices`}
        fields={prices.fields}
        onChange={prices.setFields}
        isInvalid={prices.isInvalid}
        disabled={prices.isSaving}
      />
      <InlineError error={prices.error} />
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline">
            <Trans>Cancel</Trans>
          </Button>
        </DialogClose>
        <Button type="button" disabled={!prices.canSave} isLoading={prices.isSaving} onClick={prices.save}>
          <Trans>Save</Trans>
        </Button>
      </DialogFooter>
    </>
  )
}

/**
 * A pipeline's current prices, or a dash for none, and the button that opens its price dialog. The dialog is a
 * Radix one, like the panel it opens over, so the topmost of the two owns focus and Escape, and closing it
 * returns focus to the button.
 */
export const OrgPipelinePrices = ({ pipeline }: { pipeline: OrgDeploymentAgent }) => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const [isOpen, setIsOpen] = useState(false)
  // Not derived from the pipeline id: another pipeline's switch could carry the same id.
  const idPrefix = useId()
  const input = pipeline.prices ? formatters.number(pipeline.prices.input) : ''
  const output = pipeline.prices ? formatters.number(pipeline.prices.output) : ''
  return (
    <div className="flex items-center justify-between gap-4">
      <p className="min-w-0 text-[length:var(--font-size-sm)] text-muted-foreground">
        {pipeline.prices ? (
          <Trans>
            Input {input} · Output {output} USD per 1M tokens
          </Trans>
        ) : (
          '—'
        )}
      </p>
      <Dialog open={isOpen} onOpenChange={setIsOpen}>
        <DialogTrigger asChild>
          <Button type="button" size="sm" variant="outline" aria-label={t`Edit prices for ${pipeline.name}`}>
            <Trans>Edit prices</Trans>
          </Button>
        </DialogTrigger>
        <DialogContent
          showCloseButton={false}
          // The first tabbable is the fieldset's help button, whose tooltip would take the first Escape.
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            document.getElementById(`${idPrefix}-input`)?.focus()
          }}
        >
          <PipelinePricesForm pipeline={pipeline} idPrefix={idPrefix} onSaved={() => setIsOpen(false)} />
        </DialogContent>
      </Dialog>
    </div>
  )
}
