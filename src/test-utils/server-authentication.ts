/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import * as localProviders from '@/hooks/use-local-providers'
import { afterEach, beforeEach, spyOn } from 'bun:test'

/** Call in a `describe` or at file scope: each test runs as if signed in to a server, for hooks that report to its audit log. */
export const withServerAuthentication = () => {
  let spy: ReturnType<typeof spyOn> | undefined
  beforeEach(() => {
    spy = spyOn(localProviders, 'useServerAuthentication').mockReturnValue(true)
  })
  afterEach(() => spy?.mockRestore())
}
