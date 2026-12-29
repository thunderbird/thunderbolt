/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

export { deriveFaviconUrl } from '@shared/url'

/**
 * Validates that a URL uses a safe protocol (http or https).
 * Returns false for javascript:, data:, and other potentially dangerous schemes.
 */
export const isSafeUrl = (url: string): boolean => {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * True only for parseable `mailto:` and `tel:` URLs. Kept apart from `isSafeUrl`, which
 * guards navigation targets (webview, SSO redirect, previews) and must stay http/https only.
 */
export const isContactUrl = (url: string): boolean => {
  try {
    const { protocol } = new URL(url)
    return protocol === 'mailto:' || protocol === 'tel:'
  } catch {
    return false
  }
}

/** Remove only trailing slashes from a backend URL. */
export const normalizeBackendUrl = (url: string): string => url.replace(/\/+$/, '')

/**
 * Resolve a configured backend URL to an absolute one.
 *
 * `VITE_THUNDERBOLT_CLOUD_URL` is a relative path on same-origin deployments
 * (`/v1`, the frontend image's build-arg default) so one image can serve any
 * hostname. Standalone installs can select an absolute server URL at runtime.
 * `fetch` and the OpenAI-compatible clients resolve that against the page
 * themselves, but callers that hand the value to an SDK need an absolute one.
 * Absolute values need no base, including in native webviews with an opaque origin.
 */
export const resolveAbsoluteBackendUrl = (url: string, origin?: string): string => {
  const resolved = /^https?:\/\//i.test(url) ? new URL(url) : new URL(url, origin ?? window.location.origin)
  return normalizeBackendUrl(resolved.toString())
}
