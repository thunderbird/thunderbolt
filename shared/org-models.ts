/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ImageSupport } from './defaults/models'

/** An org model as a member's app sees it. The app picks it as `org:<id>`; no upstream id or URL. */
export type MemberOrgModel = {
  id: string
  name: string
  vendor: string | null
  description: string | null
  /** The request format the backend speaks to the model's connection. */
  wire: 'openai' | 'anthropic'
  toolUsage: boolean
  isConfidential: boolean
  startWithReasoning: boolean
  reasoningEffort: string | null
  supportsParallelToolCalls: boolean
  contextWindow: number | null
  imageSupport: ImageSupport | null
}
