/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import type { AgentStep } from '@/browser/browser-controller'

/** The words for what the agent is doing to a page, in the app's language; null when it has not said. */
export const useAgentStepText = (step: AgentStep | null): string | null => {
  const { t } = useLingui()
  if (!step) {
    return null
  }
  const host = step.host
  switch (step.kind) {
    case 'open':
      return host ? t`Opening ${host}` : t`Opening a page`
    case 'read':
      return t`Reading the page`
    case 'navigate':
      return t`Navigating the page`
    case 'act':
      return t`Interacting with the page`
  }
}
