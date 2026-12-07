/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Recognizes the backend's minimum-version gate (`backend/src/middleware/app-version.ts`), which
 * answers every gated request from an older client with a 426 carrying
 * {@link appVersionUnsupportedCode} and the `minAppVersion` it requires.
 *
 * Mirrors the app's `src/lib/app-version-unsupported.ts`: the first rejection is latched for the
 * rest of the process, so a path that only sees a failed model turn (the SDK resolves the turn
 * instead of throwing) can still tell that the backend refused this build.
 */

import { settleBestEffort } from '../lib/abort.ts'
import { cliVersion } from '../version.ts'

/** The `code` the backend's app-version gate puts in its 426 body. */
export const appVersionUnsupportedCode = 'APP_VERSION_UNSUPPORTED'

/** The command that upgrades a release binary in place. */
export const updateCommand = 'thunderbolt update'

/**
 * The minimums the backend gate accepts (`N.N.N` plus an optional pre-release or build suffix), with
 * the suffix limited to semver's own characters: the body is server-controlled and goes to a
 * terminal. Like the gate, comparisons use only the numeric core (`shared/compare-semver.ts`).
 */
const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

/** Thrown (and latched) when our backend refuses this CLI's version. */
export class AppVersionUnsupportedError extends Error {
  override readonly name = 'AppVersionUnsupportedError'
  /** The rejection without the update hint, for surfaces that offer the update themselves. */
  readonly headline: string

  constructor(readonly minAppVersion: string | null) {
    const headline = minAppVersion
      ? `Your Thunderbolt CLI (v${cliVersion}) is out of date. This server needs v${minAppVersion} or newer.`
      : `Your Thunderbolt CLI (v${cliVersion}) is out of date for this server.`
    super(`${headline} Run \`${updateCommand}\` to upgrade.`)
    this.headline = headline
  }
}

let latched: AppVersionUnsupportedError | null = null

/** The rejection latched by the first 426 from our backend in this process, if any. */
export const appVersionRejection = (): AppVersionUnsupportedError | null => latched

/** @internal Clears the process latch between tests. */
export const resetAppVersionRejectionForTesting = (): void => {
  latched = null
}

/** Reads the minimum version from a 426 body when it is the gate's own envelope. */
const readGateBody = async (response: Response): Promise<{ readonly minAppVersion: string | null } | null> => {
  try {
    const body = (await response.clone().json()) as { readonly code?: unknown; readonly minAppVersion?: unknown } | null
    if (body?.code !== appVersionUnsupportedCode) return null
    const min = body.minAppVersion
    return { minAppVersion: typeof min === 'string' && versionPattern.test(min) ? min : null }
  } catch {
    return null
  }
}

/**
 * Latches and returns the rejection when `response` is the backend's app-version gate. A 426
 * without the gate's code (an edge proxy, a relayed provider) is ignored. Reads a clone, so the
 * caller keeps the body.
 */
export const detectAppVersionRejection = async (response: Response): Promise<AppVersionUnsupportedError | null> => {
  if (response.status !== 426) return null
  const body = await readGateBody(response)
  if (body === null) return null
  latched ??= new AppVersionUnsupportedError(body.minAppVersion)
  return latched
}

/**
 * Throws {@link AppVersionUnsupportedError} when `response` is the backend's app-version gate.
 * Call it on every direct backend response before interpreting the status.
 */
export const assertSupportedAppVersion = async (response: Response): Promise<void> => {
  const rejection = await detectAppVersionRejection(response)
  if (rejection) throw rejection
}

/**
 * For responses handed to a model SDK: latches a gate rejection and swaps the body for an
 * OpenAI-style error carrying the readable message, since the SDK only surfaces `body.error` and
 * the gate's `"Upgrade Required"` tells the user nothing.
 */
export const translateAppVersionRejection = async (response: Response): Promise<Response> => {
  const rejection = await detectAppVersionRejection(response)
  if (rejection === null) return response
  if (response.body) await settleBestEffort(response.body.cancel())
  return Response.json({ error: { message: rejection.message, code: appVersionUnsupportedCode } }, { status: 426 })
}

/** Finds an app-version rejection anywhere in an error's cause or aggregate chain. */
export const findAppVersionRejection = (error: unknown): AppVersionUnsupportedError | null => {
  if (error instanceof AppVersionUnsupportedError) return error
  if (error instanceof AggregateError) {
    for (const inner of error.errors) {
      const found = findAppVersionRejection(inner)
      if (found) return found
    }
  }
  if (error instanceof Error && error.cause !== undefined) return findAppVersionRejection(error.cause)
  return null
}
