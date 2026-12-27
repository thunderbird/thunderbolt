/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'

// The account switch can reload this tab. Only the tab that requested sign-in
// should present setup, even when other tabs reload to adopt the new session.
export const useSyncSetupStore = create(
  persist<{ pending: boolean }>(() => ({ pending: false }), {
    name: 'thunderbolt-sync-setup',
    storage: createJSONStorage(() => sessionStorage),
  }),
)

/** Keep the setup request through redirects until its wizard takes over or authentication ends. */
export const setSyncSetupPending = (pending: boolean) => useSyncSetupStore.setState({ pending })
