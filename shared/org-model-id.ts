/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * How an org model is named on the wire: `org:<id>`, the `model` of a `/v1/chat/*` request and
 * the app's model id. Only this id ever reaches a member's synced rows (`settings.selected_model`,
 * `chat_messages.model_id`), never the model's configuration.
 */
const orgModelIdPrefix = 'org:'

/** The pick id (`org:<id>`) of the org model whose row id is `id`. */
export const toOrgModelId = (id: string): string => `${orgModelIdPrefix}${id}`

/** The org model's row id inside a pick id, or null for any other model. */
export const parseOrgModelId = (model: unknown): string | null =>
  typeof model === 'string' && model.startsWith(orgModelIdPrefix) && model.length > orgModelIdPrefix.length
    ? model.slice(orgModelIdPrefix.length)
    : null

/** Whether a model id is an org model's pick id. */
export const isOrgModelId = (id: unknown): boolean => parseOrgModelId(id) !== null
