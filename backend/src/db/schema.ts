/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Re-export Better Auth schema tables
export * from './auth-schema'

// Re-export waitlist schema
export * from './waitlist-schema'

// Re-export PowerSync schema tables
export * from './powersync-schema'

// Re-export rate limit schema
export * from './rate-limit-schema'

// Re-export encryption schema tables (server-only, not synced via PowerSync)
export * from './encryption-schema'

// Re-export debug transcript schema (server-only, not synced via PowerSync)
export * from './debug-transcript-schema'

// Re-export OTP challenge schema (session binding for OTP verification)
export * from './otp-challenge-schema'

// Re-export inference accounting tables (server-only, not synced via PowerSync)
export * from './inference-usage-schema'

// Re-export solved captcha challenges (server-only replay protection)
export * from './captcha-schema'

// Re-export organization identity and audit tables (server-only, not synced via PowerSync)
export * from './identity-schema'

// Re-export the SCIM plugin's tables (server-only, not synced via PowerSync)
export * from './scim-schema'

// Re-export the org resources tables (server-only, not synced via PowerSync)
export * from './org-schema'
