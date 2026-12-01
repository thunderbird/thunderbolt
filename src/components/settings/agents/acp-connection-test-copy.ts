/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import type { AcpConnectionTestFailure } from '@/acp/connection-test'

/** What the screen says for each reason an agent connection test failed. Resolve with `i18n._()`. */
export const acpConnectionTestFailureMessages: Record<AcpConnectionTestFailure, MessageDescriptor> = {
  unreachable: msg`Couldn't reach the agent. Check the URL and try again.`,
  timeout: msg`The agent didn't answer in time. Try again.`,
  failed: msg`Could not connect to the agent.`,
}
