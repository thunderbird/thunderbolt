/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { HttpError, type HttpClient } from '@/lib/http'
import type { AdminPassResponse } from '@shared/admin-api'

/** Mint again this long before a pass expires, so no request leaves with one about to lapse. */
export const adminPassRenewBeforeMs = 30_000

/**
 * The admin pass for the admin server's requests: `get` reuses a live one; `renew` replaces the
 * pass the admin server refused, unless another request already did.
 */
export type AdminPassSource = {
  get: () => Promise<string>
  renew: (refused: string) => Promise<string>
}

/** A mint's outcome, kept whole so every request waiting on it can read a refusal's body. */
type MintOutcome =
  | { ok: true; pass: string }
  | { ok: false; error: unknown; refusal?: { body: string; init: ResponseInit } }

/** The outcome's pass, or a fresh copy of its error for this caller: a response body reads once. */
const unwrap = (outcome: MintOutcome) => {
  if (outcome.ok) {
    return outcome.pass
  }
  if (outcome.refusal) {
    throw new HttpError(new Response(outcome.refusal.body, outcome.refusal.init))
  }
  throw outcome.error
}

/**
 * Hold the admin pass in memory: never in storage or a URL. It is minted on the public server with
 * the app's own session (`http`), and one mint serves every request made while it runs. Its expiry
 * is reckoned from this device's clock when the mint answers, plus the lifetime the server states,
 * so a device clock that runs fast or slow doesn't matter.
 */
export const createAdminPassSource = (http: HttpClient, now: () => number = Date.now): AdminPassSource => {
  const state: { current: { pass: string; expiresAtMs: number } | null; minting: Promise<MintOutcome> | null } = {
    current: null,
    minting: null,
  }

  const mintOnce = async (): Promise<MintOutcome> => {
    try {
      const { pass, expiresIn } = await http.post('admin-pass').json<AdminPassResponse>()
      state.current = { pass, expiresAtMs: now() + expiresIn * 1000 }
      return { ok: true, pass }
    } catch (error) {
      if (!(error instanceof HttpError)) {
        return { ok: false, error }
      }
      const { status, statusText, headers } = error.response
      return { ok: false, error, refusal: { body: await error.response.text(), init: { status, statusText, headers } } }
    }
  }

  const mint = async () => {
    if (!state.minting) {
      const minting = mintOnce()
      state.minting = minting
      // Cleared once settled, however it settled: even a mint that failed before its first await.
      void minting.then(() => {
        if (state.minting === minting) {
          state.minting = null
        }
      })
    }
    return unwrap(await state.minting)
  }

  const isLive = (current: NonNullable<typeof state.current>) => current.expiresAtMs - now() > adminPassRenewBeforeMs

  return {
    get: () => (state.current && isLive(state.current) ? Promise.resolve(state.current.pass) : mint()),
    renew: (refused) => {
      if (state.current && state.current.pass !== refused && isLive(state.current)) {
        return Promise.resolve(state.current.pass)
      }
      state.current = null
      return mint()
    },
  }
}

const passSources = new WeakMap<HttpClient, { sessionKey: string; source: AdminPassSource }>()

/**
 * The pass source for one app session: every admin screen shares it, and a different signed-in
 * session gets its own, so a pass never outlives the session that minted it on this page.
 */
export const getAdminPassSource = (http: HttpClient, sessionKey: string): AdminPassSource => {
  const cached = passSources.get(http)
  if (cached?.sessionKey === sessionKey) {
    return cached.source
  }
  const source = createAdminPassSource(http)
  passSources.set(http, { sessionKey, source })
  return source
}
