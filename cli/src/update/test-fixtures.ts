/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { appVersionUnsupportedCode } from './version-gate.ts'

/** The exact 426 envelope `backend/src/middleware/app-version.ts` returns. */
export const appVersionGateResponse = (minAppVersion: unknown = '0.1.170'): Response =>
  Response.json(
    { success: false, data: null, error: 'Upgrade Required', code: appVersionUnsupportedCode, minAppVersion },
    { status: 426, statusText: 'Upgrade Required' },
  )
