/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { hashValues } from '@/lib/utils'
import type { ModelProfile } from '@/types'
import { defaultModelProfileDeepSeekV41Flash } from './deepseek-flash'
import { defaultModelProfileGlm53 } from './glm'
import { defaultModelProfileKimiK31Pro } from './kimi'
import { defaultModelProfileOpus55 } from './opus'

export { defaultModelProfileDeepSeekV41Flash } from './deepseek-flash'
export { defaultModelProfileGlm53 } from './glm'
export { defaultModelProfileKimiK31Pro } from './kimi'
export { defaultModelProfileOpus55 } from './opus'

/**
 * Compute hash of user-editable fields for a model profile.
 * Includes deletedAt to treat soft-delete as a user configuration choice.
 * Excludes modelId (PK) and defaultHash (the hash itself).
 */
export const hashModelProfile = (profile: ModelProfile): string =>
  hashValues([
    profile.temperature,
    profile.maxSteps,
    profile.maxAttempts,
    profile.nudgeThreshold,
    profile.useSystemMessageModeDeveloper,
    profile.toolsOverride,
    profile.linkPreviewsOverride,
    profile.chatModeAddendum,
    profile.searchModeAddendum,
    profile.researchModeAddendum,
    profile.citationReinforcementEnabled,
    profile.citationReinforcementPrompt,
    profile.nudgeFinalStep,
    profile.nudgePreventive,
    profile.nudgeRetry,
    profile.nudgeSearchFinalStep,
    profile.nudgeSearchPreventive,
    profile.nudgeSearchRetry,
    profile.providerOptions ? JSON.stringify(profile.providerOptions) : null,
    profile.deletedAt,
  ])

/** All default model profiles for iteration */
export const defaultModelProfiles: ReadonlyArray<ModelProfile> = [
  defaultModelProfileOpus55,
  defaultModelProfileDeepSeekV41Flash,
  defaultModelProfileGlm53,
  defaultModelProfileKimiK31Pro,
] as const

/**
 * Monotonic version of the bundled profile content. Profiles do not ride the
 * models gate: `/config` carries an epoch once an admin changes anything, so a
 * models version cannot order profile changes across app builds.
 *
 * The paired snapshot test in `model-profiles.test.ts` fails on any change to
 * the defaults without a matching version bump.
 */
export const defaultModelProfilesVersion = 1
