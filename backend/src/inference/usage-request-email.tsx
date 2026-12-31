/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getSettings } from '@/config/settings'
import type { QueryableDatabase } from '@/db/client'
import { getEmailI18n, resolveEmailLocale } from '@/emails/i18n'
import { UsageRequestEmail, usageRequestSubject } from '@/emails/usage-request'
import { listAdmins } from '@/identity/admin/members'
import { sendEmail, shouldSkipEmail } from '@/lib/resend'

/** Notify each current admin separately. A delivery failure leaves the committed request open for review. */
export const notifyUsageRequest = async (
  database: QueryableDatabase,
  email: string,
  language: string | null,
  { skip = shouldSkipEmail, send = sendEmail } = {},
) => {
  try {
    if (skip()) {
      return
    }
    const admins = await listAdmins(database)
    const i18n = getEmailI18n(resolveEmailLocale(language))
    const reviewUrl = new URL('/admin/usage?tab=limits', getSettings().appUrl).href
    const subject = usageRequestSubject(i18n)
    const react = <UsageRequestEmail i18n={i18n} email={email} reviewUrl={reviewUrl} />
    for (const to of new Set(admins.map((admin) => admin.email))) {
      try {
        await send({ to, subject, react })
      } catch {
        console.error('Usage request notification failed: delivery')
      }
    }
  } catch {
    console.error('Usage request notification failed: preparation')
  }
}
