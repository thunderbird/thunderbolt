/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The sync scale run: the e2ee harness (real PowerSync, backend and production build) with one long spec instead of
 * the suite. Run it through `bun run perf:sync-scale`, which boots the harness. Options are environment variables
 * (`SYNC_SCALE_PROFILE`, `SYNC_SCALE_CHATS`, `SYNC_SCALE_HISTORY`, `SYNC_SCALE_TIMEOUT_MINUTES`), read by the spec.
 */

import { defineConfig } from '@playwright/test'
import e2eeConfig from './playwright.e2ee.config'

const waitMinutes = Number(process.env.SYNC_SCALE_TIMEOUT_MINUTES ?? 120)
const profile = process.env.SYNC_SCALE_PROFILE ?? 'agent-heavy'

export default defineConfig({
  ...e2eeConfig,
  testMatch: '**/e2e/perf/sync-scale.spec.ts',
  testIgnore: undefined,
  workers: 1,
  retries: 0,
  reporter: 'list',
  // One directory per profile, so a second run in the same job does not clear the first run's traces and logs.
  outputDir: `test-results/sync-scale-${profile}`,
  // The longest wait plus a margin, so a stalled run fails inside the job's own time limit.
  timeout: (waitMinutes + 5) * 60_000,
})
