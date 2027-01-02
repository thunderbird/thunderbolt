/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { HttpClient } from '@/lib/http'
import type { UsageRequestStatus } from '@shared/usage-limits'

/** Read the signed-in member's eligibility, even when the org hides the usage meters. */
export const getUsageRequestStatus = (httpClient: HttpClient) =>
  httpClient.get('org/usage-request').json<UsageRequestStatus>()

/** Ask for more usage. The server identifies the member and the limit they reached. */
export const requestMoreUsage = async (httpClient: HttpClient): Promise<void> => {
  await httpClient.post('org/usage-request')
}
