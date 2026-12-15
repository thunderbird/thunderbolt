/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'

/** Starts the bar visibly filled, so a load that reports no progress yet still shows. */
const minimumProgress = 5

/** A thin bar along the bottom of its positioned parent while a page loads; `progress` is 0 to 100. */
export const PreviewLoadProgress = ({ progress = 0 }: { progress?: number }) => {
  const { t } = useLingui()
  return (
    <div
      role="progressbar"
      aria-label={t`Page loading`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={progress}
      className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5"
    >
      <div
        className="h-full bg-primary transition-[width] duration-200"
        style={{ width: `${Math.max(progress, minimumProgress)}%` }}
      />
    </div>
  )
}
