/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Whether a model reads image attachments. */
export const imageSupportValues = ['supported', 'unsupported'] as const

export type ImageSupport = (typeof imageSupportValues)[number]
