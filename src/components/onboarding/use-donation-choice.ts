/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useSettings } from '@/hooks/use-settings'
import { useTelemetryStatus } from '@/lib/posthog'
import { useMutation } from '@tanstack/react-query'
import type { DonationControl } from './onboarding-celebration-step'

type DonationChoice = {
  /** Present only when telemetry is configured; the last step offers no choice otherwise. */
  donation?: DonationControl
  /** True while the choice is unknown or unsaved, so finishing onboarding cannot skip it. */
  blocksCompletion: boolean
  saveFailed: boolean
}

/**
 * Owns the usage-data choice on the last onboarding step. Completion waits for telemetry to
 * settle: analytics attaches after first paint, so a slow config must not hide the choice from a
 * user who then finishes onboarding with collection on by default.
 */
export const useDonationChoice = (isNavigating: boolean): DonationChoice => {
  const telemetry = useTelemetryStatus()
  const { dataCollection } = useSettings({ data_collection: true })
  const save = useMutation({ mutationFn: (enabled: boolean) => dataCollection.setValue(enabled) })
  const isSaving = dataCollection.isLoading || save.isPending

  if (telemetry !== 'available') {
    return { blocksCompletion: telemetry === 'pending', saveFailed: false }
  }
  return {
    donation: { enabled: dataCollection.value, onChange: save.mutate, disabled: isSaving || isNavigating },
    blocksCompletion: isSaving || save.isError,
    saveFailed: save.isError,
  }
}
