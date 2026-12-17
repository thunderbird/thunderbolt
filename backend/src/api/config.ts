/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { configRoutesPrefix, emailLogoRoute } from '@/api/config-paths'
import type { Auth } from '@/auth/auth'
import { resolveAuthSession } from '@/auth/elysia-plugin'
import type { BrandingAssets } from '@/branding/assets'
import type { BrandingFile } from '@/branding/download'
import { bundledEmailLogoUrl } from '@/branding/email-logo'
import { isPasskeyEnabled, type Settings } from '@/config/settings'
import type { QueryableDatabase } from '@/db/client'
import { getSafeLogMessage, safeErrorHandler } from '@/middleware/error-handling'
import { loadMemberGroups } from '@/org/access'
import { getConfigModels } from '@/org/builtin-models'
import { toPublicBranding } from '@shared/branding'
import { Elysia } from 'elysia'

// Sandboxed and never sniffed: an SVG logo opened directly from the API origin
// must not run script — on single-origin deployments that origin is the app's.
const brandingFileHeaders = {
  'Content-Security-Policy': 'sandbox',
  'X-Content-Type-Options': 'nosniff',
  'Content-Disposition': 'attachment',
  'Cross-Origin-Resource-Policy': 'cross-origin',
}

const serveBrandingFile = (file: BrandingFile, cacheControl: string) =>
  new Response(file.bytes, {
    headers: { ...brandingFileHeaders, 'Content-Type': file.type, 'Cache-Control': cacheControl },
  })

// Email clients render PNG and JPEG; few render SVG or WebP.
const emailLogoTypes = new Set(['image/png', 'image/jpeg'])

// Content-addressed names never change meaning, so clients may cache them forever.
// A branding file's served name (see `contentName`); anything else cannot exist, so skip the database.
const contentNamePattern = /^[a-f0-9]{32}\.[a-z0-9]+$/
const immutableCache = 'public, max-age=31536000, immutable'
// The email logo's URL is fixed while what it serves isn't: a redirect sent
// before the download landed must expire, so mail proxies re-check hourly.
const emailLogoCache = 'public, max-age=3600'

/**
 * Public app config — the single source of deployment-level UI capability flags
 * (no auth, fetched at boot). The frontend mirrors this into its config store and
 * falls back to the cached value when offline (standalone mode keeps working).
 *
 * `defaults` ships the reconciled default sets (models today, more to follow), so
 * a lineup change doesn't require a client release. The
 * models are the org models table's rows the caller may use, read from the session
 * when there is one, so that response is private. A read failure omits them, which
 * leaves the lineup a device already holds. See "Reconciled defaults and version
 * bumps" in AGENTS.md.
 *
 * `branding` is the stored branding (plus the env-only transcript recipient) with the logo swapped for the
 * files the backend downloaded and the font faces it resolved; the files are
 * served at `/config/branding/:file`, under `/config` because they are public
 * config too, and so share its app-version exemption.
 *
 * @param settings - The backend settings.
 * @param brandingAssets - The stored branding, its font faces and files, as this instance last loaded them.
 * @param database - Where the org models and the caller's membership are read from.
 * @param auth - Resolves the caller's session, which decides whether members-only models ship.
 */
export const createConfigRoutes = (
  settings: Settings,
  brandingAssets: BrandingAssets,
  database: QueryableDatabase,
  auth: Auth,
) => {
  /** Whether the request's session is a member with access now; no session, an anonymous user or a non-member is not. */
  const isMember = async (headers: Headers) => {
    const session = await resolveAuthSession(auth, headers)
    if (!session?.user || session.user.isAnonymous) {
      return false
    }
    const { adapter } = await auth.$context
    return (await loadMemberGroups({ adapter, database }, session.user.id)) !== null
  }
  // The public bootstrap endpoint answers even when the models can't be read; it just omits them.
  const configModels = async (headers: Headers) => {
    try {
      return await getConfigModels(database, { isMember: await isMember(headers) })
    } catch (error) {
      console.error('Config models read failed, omitting them', getSafeLogMessage(error))
      return undefined
    }
  }
  // A failed refresh keeps serving the last snapshot, so the public bootstrap endpoint never 500s on it.
  // Concurrent requests share one read of the stored branding.
  const refreshing: { current?: Promise<void> } = {}
  const refreshBranding = () => {
    refreshing.current ??= (async () => {
      try {
        await brandingAssets.refresh()
      } catch (error) {
        console.error('Config branding refresh failed, serving the last snapshot', getSafeLogMessage(error))
      } finally {
        refreshing.current = undefined
      }
    })()
    return refreshing.current
  }
  const publicBranding = () => {
    const storedBranding = brandingAssets.branding()
    const { logo: _logo, ...stored } = storedBranding ?? {}
    const debugTranscriptRecipient = settings.branding?.debugTranscriptRecipient
    if (!storedBranding && !debugTranscriptRecipient) {
      return undefined
    }
    return toPublicBranding(
      { ...stored, debugTranscriptRecipient },
      { fonts: brandingAssets.fonts(), logo: brandingAssets.logo() },
    )
  }
  return (
    new Elysia({ prefix: configRoutesPrefix })
      .onError(safeErrorHandler)
      .get('/', async ({ request, set }) => {
        await refreshBranding()
        // The models differ by caller, so no cache may hold one caller's answer for another.
        set.headers['cache-control'] = 'private, no-store'
        return {
          // Compatibility shim, not a live flag. E2EE is unconditionally on, but
          // pre-cutover bundles gate `encodeForUpload` on `config.e2eeEnabled`, and
          // `updateConfig` replaces the whole config object — so omitting this key
          // makes a stale client read it as `undefined`, skip encryption, and upload
          // PLAINTEXT into an account current clients treat as encrypted. There is no
          // bulk re-encryption pass, so that data stays plaintext forever.
          // Safe to delete once MIN_APP_VERSION is at or above the first release that
          // shipped always-on E2EE, which 426s every client that still reads this.
          e2eeEnabled: true,
          authMode: settings.authMode,
          authAllowAnonymous: settings.authAllowAnonymous,
          openSignupEnabled: settings.openSignupEnabled,
          captchaProvider: settings.captchaProvider,
          orgEscrowEnabled: settings.orgEscrowEnabled,
          debugTranscriptsEnabled: settings.debugTranscriptsEnabled,
          passkeyEnabled: isPasskeyEnabled(settings),
          // The client's sync-unlock assertion must name the same RP ID as sign-in, or
          // an apex PASSKEY_RP_ID wouldn't find the passkey from a subdomain.
          passkeyRpId: isPasskeyEnabled(settings) ? settings.passkeyRpId : undefined,
          // Inverted so the env reads as an opt-in switch ("disable") while the wire
          // contract reads as a positive capability ("enabled").
          builtInAgentEnabled: !settings.disableBuiltInAgent,
          allowCustomAgents: settings.allowCustomAgents,
          minimalMode: settings.minimalMode,
          brandLogoUrl: settings.brandLogoUrl,
          brandLogoDarkUrl: settings.brandLogoDarkUrl,
          brandLogoAlt: settings.brandLogoAlt,
          // Omitted when there is none, so the client keeps its bundled theme. `fonts` lists only the
          // faces that have landed; `logo` is omitted when none is stored. The transcript recipient
          // stays in env.
          branding: publicBranding(),
          // Omit when unset so the frontend treats it as "no enforcement" without parsing an empty string as semver.
          minAppVersion: settings.minAppVersion || undefined,
          // Where the admin screens send their requests: the admin server, which is not public. Null when
          // this deployment runs none.
          adminApiUrl: settings.adminApiUrl || null,
          defaults: {
            models: await configModels(request.headers),
          },
        }
      })
      // The light logo for emails: the operator's when email clients can show it,
      // else a redirect to the bundled mark.
      .get(emailLogoRoute, async () => {
        // A peer may have just stored the logo; the redirect below is cached for an hour.
        if (!brandingAssets.logo()) {
          await refreshBranding()
        }
        const light = brandingAssets.logo()?.light
        const file = light && emailLogoTypes.has(light.type) ? brandingAssets.file(light.file) : undefined
        if (!file) {
          return new Response(null, {
            status: 302,
            headers: { Location: bundledEmailLogoUrl(settings.appUrl), 'Cache-Control': emailLogoCache },
          })
        }
        return serveBrandingFile(file, emailLogoCache)
      })
      .get('/branding/:file', async ({ params, status }) => {
        // A peer instance may have served a /config naming a file this one hasn't loaded yet.
        if (!brandingAssets.file(params.file) && contentNamePattern.test(params.file)) {
          await refreshBranding()
        }
        const file = brandingAssets.file(params.file)
        if (!file) {
          return status(404, 'Not found')
        }
        return serveBrandingFile(file, immutableCache)
      })
  )
}
