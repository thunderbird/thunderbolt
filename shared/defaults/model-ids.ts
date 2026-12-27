/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The row ids of the seeded models. Safe for the app to import: unlike `./models`, this file holds no
 * lineup, only the ids that profiles and automations point at.
 */
export const defaultModelIds = {
  opus55: '019af08a-c27b-7074-8aac-95315d1ef3fd',
  deepseekV41Flash: '01a06dd7-67ee-75be-b957-2b746271c49d',
  glm53: '019e7580-2b0e-719c-a43f-d2b56e7f31b4',
  kimiK31Pro: '01a20a11-f788-72b9-910e-f1bbdf4d5e93',
} as const
