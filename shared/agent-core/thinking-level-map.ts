/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Api, Model } from '@earendil-works/pi-ai'

/**
 * Apply levels that differ from a borrowed catalog entry. The built model and the reasoning picker both merge
 * through here, so they offer and send the same levels.
 */
export const withThinkingLevelOverrides = <M extends Model<Api>>(model: M, overrides?: M['thinkingLevelMap']): M =>
  overrides ? { ...model, thinkingLevelMap: { ...model.thinkingLevelMap, ...overrides } } : model
