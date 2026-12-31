/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { I18n } from '@lingui/core'
import { Button, Section, Text } from 'react-email'
import { EmailLayout, emailAppName } from './email-layout'
import { getEmailI18n } from './i18n'

type UsageRequestEmailProps = {
  i18n: I18n
  email: string
  reviewUrl: string
}

/** Subject and preview for the admin notification. */
export const usageRequestSubject = (i18n: I18n) =>
  i18n._({ id: 'Request for more usage in {appName}', values: { appName: emailAppName() } })

export const UsageRequestEmail = ({ i18n, email, reviewUrl }: UsageRequestEmailProps) => (
  <EmailLayout i18n={i18n} preview={usageRequestSubject(i18n)}>
    <Section className="bg-tb-card border border-solid border-tb-border rounded-2xl text-center px-8 py-8">
      <Text className="text-sm text-tb-card-text m-0 mb-6">
        {i18n._({
          id: '{email} has asked for more usage. Review their usage before you decide on the request.',
          values: { email },
        })}
      </Text>
      <Button
        href={reviewUrl}
        className="bg-tb-button text-tb-button-text text-sm font-medium rounded-xl px-6 py-2.5 box-border"
      >
        {i18n._({ id: 'Review usage requests' })}
      </Button>
    </Section>
  </EmailLayout>
)

UsageRequestEmail.PreviewProps = {
  i18n: getEmailI18n('en'),
  email: 'member@example.com',
  reviewUrl: 'https://example.com/admin/usage?tab=limits',
} satisfies UsageRequestEmailProps

export default UsageRequestEmail
