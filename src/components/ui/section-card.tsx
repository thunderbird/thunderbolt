/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ReactNode } from 'react'
import { Card, CardContent } from './card'

type SectionCardProps = {
  title: string
  /** A control on the title's row, such as a section's reset button. */
  action?: ReactNode
  children: ReactNode
  className?: string
}

export const SectionCard = ({ title, action, children, className }: SectionCardProps) => {
  return (
    <>
      <div className="-mb-2 flex items-center justify-between gap-4">
        <h3 className="text-lg font-semibold">{title}</h3>
        {action}
      </div>
      <Card className={className}>
        <CardContent>{children}</CardContent>
      </Card>
    </>
  )
}
