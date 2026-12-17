/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType } from '@/db/client'
import { orgBranding } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { getSafeLogMessage } from '@/middleware/error-handling'
import type { FontDownloadStatus } from '@shared/admin-api'
import { eq } from 'drizzle-orm'
import { isRetryable, type BrandingFetch, type BrandingLogger } from './download'
import { downloadFontFamily, familiesToLoad } from './fonts'
import { encodeFiles, pruneFiles } from './stored-files'

type Database = typeof DbType

export type FontDownloadOptions = {
  fetchFn: BrandingFetch
  logger: BrandingLogger
  /** How a failed download is retried later; tests run retries by hand. */
  schedule?: (retry: () => Promise<void>, delayMs: number) => void
}

/**
 * Backoff before retry number `attemptNumber` (from 0): 30s, 1m, 2m, … capped at 15 minutes, so a
 * host that is down at boot gets picked up soon after it recovers, and one that never answers
 * costs a log line a quarter-hour.
 */
const retryDelayMs = (attemptNumber: number) => Math.min(30_000 * 2 ** attemptNumber, 15 * 60_000)

/** Runs `retry` after `delayMs` without keeping the process alive. */
const scheduleRetry = (retry: () => Promise<void>, delayMs: number) => {
  setTimeout(() => void retry(), delayMs).unref()
}

// Families with a live attempt or scheduled retry in this process, per options object.
const ownedChains = new WeakMap<FontDownloadOptions, Set<string>>()

// Options with a queue-read retry scheduled, so repeated failed reads (the periodic refresh during
// an outage) share one retry instead of each adding a chain.
const queueReadRetries = new WeakSet<FontDownloadOptions>()

type Downloaded = Awaited<ReturnType<typeof downloadFontFamily>>
type Outcome = { kind: 'done'; downloaded: Downloaded } | { kind: 'status'; status: FontDownloadStatus | null }

/** The wanted families whose status is one of `statuses`. */
const queuedFamilies = async (database: Database, statuses: FontDownloadStatus[]) => {
  const [row] = await database
    .select({ value: orgBranding.value, fontStatus: orgBranding.fontStatus })
    .from(orgBranding)
    .where(eq(orgBranding.orgId, getCurrentOrganizationId()))
  if (!row) {
    return []
  }
  const wanted = new Set(familiesToLoad(row.value))
  return Object.entries(row.fontStatus)
    .filter(([family, status]) => wanted.has(family) && statuses.includes(status))
    .map(([family]) => family)
}

/**
 * Write one family's result under the row lock. A family no longer wanted is discarded, so a
 * download that outlived an edit never resurrects its faces; two processes racing write the same
 * content-addressed files.
 */
const recordOutcome = async (database: Database, family: string, outcome: Outcome) => {
  await database.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(orgBranding)
      .where(eq(orgBranding.orgId, getCurrentOrganizationId()))
      .for('update')
    if (!row || !familiesToLoad(row.value).includes(family)) {
      return
    }
    // A result is only for a family still queued: a replica that lost the race must not overwrite
    // the winner's, and rewriting the same status would bump `updated_at` for every replica.
    const current = row.fontStatus[family]
    if (
      (current !== 'pending' && current !== 'retrying') ||
      (outcome.kind === 'status' && outcome.status === current)
    ) {
      return
    }
    const { [family]: _removed, ...otherStatuses } = row.fontStatus
    const fontStatus =
      outcome.kind === 'status' && outcome.status ? { ...otherStatuses, [family]: outcome.status } : otherStatuses
    const fontFaces =
      outcome.kind === 'done' && outcome.downloaded
        ? [...row.fontFaces.filter((face) => face.family !== family), ...outcome.downloaded.faces]
        : row.fontFaces
    const files =
      outcome.kind === 'done' && outcome.downloaded
        ? { ...row.files, ...encodeFiles(outcome.downloaded.files) }
        : row.files
    await tx
      .update(orgBranding)
      .set({ fontFaces, fontStatus, files: pruneFiles(files, row.value, fontFaces) })
      .where(eq(orgBranding.orgId, row.orgId))
  })
}

/**
 * Download every family whose status is `pending` (or, with `resume`, also `retrying`) into the
 * branding row. A family
 * Google doesn't host is cleared (assumed installed on devices); a retryable failure is marked
 * `retrying` and rescheduled with backoff; any other failure is marked `failed` until a save
 * re-queues it. Resolves when every first attempt has finished; it never rejects.
 *
 * A family this process already has a chain for is skipped, so `resume` (boot and the periodic
 * refresh) only starts `retrying` families no live process owns, such as after a restart or a
 * scale-down. Replicas may briefly race on one family; the first result wins.
 *
 * @param database - The database holding `org_branding`.
 * @param options - The fetch, logger and retry scheduler.
 * @param resume - Also start the families marked `retrying` that have no chain here.
 */
export const downloadPendingFonts = async (
  database: Database,
  options: FontDownloadOptions,
  resume = false,
): Promise<void> => {
  const { fetchFn, logger, schedule = scheduleRetry } = options
  const owned = ownedChains.get(options) ?? new Set<string>()
  ownedChains.set(options, owned)

  const download = async (family: string) => {
    try {
      return { ok: true as const, downloaded: await downloadFontFamily(family, fetchFn) }
    } catch (error) {
      return { ok: false as const, error }
    }
  }

  // One retry path per family: a retryable failure schedules its own and swallows a failed status
  // write; anything else that throws schedules here, once.
  const attempt = async (family: string, attemptNumber: number): Promise<void> => {
    let retryScheduled = false
    const retryLater = () => {
      retryScheduled = true
      schedule(() => attempt(family, attemptNumber + 1), retryDelayMs(attemptNumber))
    }
    try {
      if (!(await queuedFamilies(database, ['pending', 'retrying'])).includes(family)) {
        return
      }
      const result = await download(family)
      if (!result.ok) {
        const context = { family, error: getSafeLogMessage(result.error), attempt: attemptNumber + 1 }
        if (!isRetryable(result.error)) {
          logger.error(context, 'Branding font download failed and will not be retried; save the branding to retry')
          await recordOutcome(database, family, { kind: 'status', status: 'failed' })
          return
        }
        logger.warn({ ...context, retryInMs: retryDelayMs(attemptNumber) }, 'Branding font download failed; retrying')
        // Scheduled first, so a failed status write cannot end the chain, and not again by the catch below.
        retryLater()
        try {
          await recordOutcome(database, family, { kind: 'status', status: 'retrying' })
        } catch (error) {
          logger.error({ family, error: getSafeLogMessage(error) }, 'Branding font retry status could not be stored')
        }
        return
      }
      if (!result.downloaded) {
        logger.info({ family }, 'Branding font not on Google Fonts; assuming it is installed on devices')
        await recordOutcome(database, family, { kind: 'status', status: null })
        return
      }
      await recordOutcome(database, family, { kind: 'done', downloaded: result.downloaded })
      logger.info({ family, faces: result.downloaded.faces.length }, 'Branding font loaded from Google Fonts')
    } catch (error) {
      logger.error({ family, error: getSafeLogMessage(error) }, 'Branding font result could not be stored')
      // A saved family stays queued, so keep a chain alive for it; the next attempt drops out if another process finished.
      retryLater()
    } finally {
      if (!retryScheduled) {
        owned.delete(family)
      }
    }
  }

  // A failed first read leaves no family to retry, so the whole start is retried.
  const start = async (startAttempt: number): Promise<void> => {
    try {
      const families = await queuedFamilies(database, resume ? ['pending', 'retrying'] : ['pending'])
      const unowned = families.filter((family) => !owned.has(family))
      unowned.forEach((family) => owned.add(family))
      await Promise.all(unowned.map((family) => attempt(family, 0)))
    } catch (error) {
      logger.error({ error: getSafeLogMessage(error) }, 'Branding font downloads could not start; retrying')
      if (queueReadRetries.has(options)) {
        return
      }
      queueReadRetries.add(options)
      schedule(() => {
        queueReadRetries.delete(options)
        return start(startAttempt + 1)
      }, retryDelayMs(startAttempt))
    }
  }
  await start(0)
}
