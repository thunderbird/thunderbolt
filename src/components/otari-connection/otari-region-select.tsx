/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans } from '@lingui/react/macro'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { otariRegionOrigins } from '@/lib/otari-auth'

type Props = {
  id: string
  origin: string
  disabled?: boolean
  onChange: (origin: string) => void
}

/** Pick the otari.ai region before sign-in: each region holds its own accounts. */
export const OtariRegionSelect = ({ id, origin, disabled, onChange }: Props) => (
  <div className="flex w-full flex-col gap-2">
    <Label htmlFor={id}>
      <Trans>Data region</Trans>
    </Label>
    <Select value={origin} disabled={disabled} onValueChange={onChange}>
      <SelectTrigger id={id} className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={otariRegionOrigins.us}>
          <Trans>United States</Trans>
        </SelectItem>
        <SelectItem value={otariRegionOrigins.eu}>
          <Trans>European Union</Trans>
        </SelectItem>
      </SelectContent>
    </Select>
  </div>
)
