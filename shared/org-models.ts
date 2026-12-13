/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Who sees a model: every user, signed out included, or only org members. The order feeds a SQL CHECK,
 * so reordering it needs a migration.
 */
export const orgModelVisibilities = ['everyone', 'members'] as const
export type OrgModelVisibility = (typeof orgModelVisibilities)[number]
