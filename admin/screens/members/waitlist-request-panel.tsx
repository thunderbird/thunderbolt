/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { DetailPanel } from '@/components/detail-panel'
import { DetailField } from '@/components/settings/detail-field'
import { useFormatters } from '@/i18n/use-formatters'
import type { WaitlistRequest } from '@shared/admin-api'
import { ItemActionsMenu, type ItemAction } from '../../components/item-actions'

type WaitlistRequestPanelProps = {
  request: WaitlistRequest
  onClose: () => void
  /** The request's actions for the ⋯ menu, the same ones its row offers. */
  actions: ItemAction[]
}

/** A pending waitlist request: the address and when it asked. */
export const WaitlistRequestPanel = ({ request, onClose, actions }: WaitlistRequestPanelProps) => {
  const { t } = useLingui()
  const formatters = useFormatters()

  return (
    <DetailPanel
      title={request.email}
      subtitle={t`Waitlist request`}
      onClose={onClose}
      actions={<ItemActionsMenu actions={actions} />}
    >
      <DetailField label={<Trans comment="Label for the date a waitlist request was made">Asked</Trans>}>
        <p className="text-base leading-snug text-foreground">{formatters.date(request.createdAt)}</p>
      </DetailField>
    </DetailPanel>
  )
}
