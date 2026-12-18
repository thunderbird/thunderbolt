/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType } from '@/db/client'
import { getSafeLogMessage } from '@/middleware/error-handling'
import type { BrandingAssets } from './assets'
import { downloadPendingFonts, type FontDownloadOptions } from './font-downloads'

/** What a server needs to keep its branding current: the instance's assets and the font download wiring. */
export type BrandingDeps = { assets: BrandingAssets; fontDownloads: FontDownloadOptions }

// How often each process re-reads the stored branding, bounding how stale emails and peers can be.
const brandingRefreshMs = 30_000

/** Reloads the assets, logging instead of throwing: the refresh interval catches up from a failure. */
export const createQuietRefresh =
  ({ assets, fontDownloads }: BrandingDeps) =>
  async () => {
    try {
      await assets.refresh()
    } catch (error) {
      fontDownloads.logger.warn({ error: getSafeLogMessage(error) }, 'Branding refresh failed')
    }
  }

/** Whether `work` settles within `ms`. */
const finishesWithin = async (work: Promise<void>, ms: number) =>
  Promise.race([
    (async () => {
      await work
      return true
    })(),
    (async () => {
      await Bun.sleep(ms)
      return false
    })(),
  ])

/**
 * Load the stored branding, resume the font downloads a restart interrupted, and keep up with
 * edits and finished downloads made through other processes. A download still running (or failed
 * and retrying) lands later, picked up by the refresh interval, which also resumes any
 * queued download no process is running.
 *
 * @param database - The database holding `org_branding`.
 * @param deps - The assets to reload and the font download wiring.
 * @param startupWaitMs - How long to wait for the downloads before serving; omit to not wait.
 * @returns The refresh a branding save runs.
 */
export const startBranding = async (database: typeof DbType, deps: BrandingDeps, startupWaitMs?: number) => {
  const refresh = createQuietRefresh(deps)
  await deps.assets.refresh()
  const downloads = (async () => {
    await downloadPendingFonts(database, deps.fontDownloads, true)
    await refresh()
  })()
  if (startupWaitMs !== undefined) {
    if (!(await finishesWithin(downloads, startupWaitMs))) {
      deps.fontDownloads.logger.warn(
        { waitedMs: startupWaitMs },
        'Branding downloads still running; starting without them, they appear in /config once they land',
      )
    }
    // Faces that landed while waiting, even when the rest are still downloading.
    await refresh()
  }
  // Also resumes queued fonts no process owns, e.g. after the replica running their retries went away.
  setInterval(() => {
    void downloadPendingFonts(database, deps.fontDownloads, true)
    void refresh()
  }, brandingRefreshMs).unref()
  return refresh
}
