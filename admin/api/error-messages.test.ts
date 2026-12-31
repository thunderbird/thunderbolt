/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { HttpError } from '@/lib/http'
import { describe, expect, it } from 'bun:test'
import { AdminServerUnavailableError } from './admin-http'
import { AdminApiError } from './client'
import { adminErrorMessages, adminServerMessages, getAdminErrorMessage } from './error-messages'

describe('getAdminErrorMessage', () => {
  it('explains quota and request failures', () => {
    for (const code of [
      'USAGE_QUOTA_UNAVAILABLE',
      'USAGE_LIMIT_CHANGED',
      'USAGE_REQUEST_NOT_FOUND',
      'USAGE_REQUEST_RESOLVED',
    ] as const) {
      expect(getAdminErrorMessage(new AdminApiError(409, code, {}))).toBe(adminErrorMessages[code])
    }
  })
  it("uses the code's message", () => {
    expect(getAdminErrorMessage(new AdminApiError(409, 'GROUP_NAME_TAKEN', {}))).toBe(
      adminErrorMessages.GROUP_NAME_TAKEN,
    )
  })

  it('explains a group that is managed by the identity provider', () => {
    expect(getAdminErrorMessage(new AdminApiError(409, 'GROUP_MANAGED_BY_IDP', {}))).toBe(
      adminErrorMessages.GROUP_MANAGED_BY_IDP,
    )
  })

  it('explains the last admin and a claim that needs an SSO mode', () => {
    expect(getAdminErrorMessage(new AdminApiError(409, 'LAST_ADMIN', {}))).toBe(adminErrorMessages.LAST_ADMIN)
    expect(getAdminErrorMessage(new AdminApiError(409, 'SSO_MODE_REQUIRED', {}))).toBe(
      adminErrorMessages.SSO_MODE_REQUIRED,
    )
  })

  it('explains a member an identity provider still manages', () => {
    expect(getAdminErrorMessage(new AdminApiError(409, 'MEMBER_IDP_MANAGED', {}))).toBe(
      adminErrorMessages.MEMBER_IDP_MANAGED,
    )
  })

  it('explains an email another member already uses', () => {
    expect(getAdminErrorMessage(new AdminApiError(409, 'MEMBER_EMAIL_TAKEN', {}))).toBe(
      adminErrorMessages.MEMBER_EMAIL_TAKEN,
    )
  })

  it('does not take an inherited property name for a code', () => {
    const generic = getAdminErrorMessage(new Error('boom'))
    for (const code of ['toString', 'constructor', '__proto__']) {
      expect(getAdminErrorMessage(new AdminApiError(500, code, {}))).toBe(generic)
    }
  })

  it('explains a waitlist request that no longer exists', () => {
    expect(getAdminErrorMessage(new AdminApiError(404, 'WAITLIST_REQUEST_NOT_FOUND', {}))).toBe(
      adminErrorMessages.WAITLIST_REQUEST_NOT_FOUND,
    )
    expect(adminErrorMessages.WAITLIST_REQUEST_NOT_FOUND).not.toBe(getAdminErrorMessage(new Error('boom')))
  })

  it('says an approved request got no email, and that they can still sign in', () => {
    expect(getAdminErrorMessage(new AdminApiError(502, 'WAITLIST_APPROVAL_EMAIL_FAILED', {}))).toBe(
      adminErrorMessages.WAITLIST_APPROVAL_EMAIL_FAILED,
    )
  })

  it('falls back for an unknown code or error', () => {
    const generic = getAdminErrorMessage(new Error('boom'))
    expect(getAdminErrorMessage(new AdminApiError(500, 'SOMETHING_NEW', {}))).toBe(generic)
    expect(getAdminErrorMessage(new HttpError(new Response(null, { status: 500 })))).toBe(generic)
  })

  it('says when the server is unreachable', () => {
    const network = getAdminErrorMessage(new TypeError('Failed to fetch'))
    expect(network).not.toBe(getAdminErrorMessage(new Error('boom')))
  })

  it('says why the admin server could not answer', () => {
    for (const problem of ['not_configured', 'unreachable', 'local_network_access_denied'] as const) {
      expect(getAdminErrorMessage(new AdminServerUnavailableError(problem))).toBe(adminServerMessages[problem])
    }
    expect(adminServerMessages.unreachable).not.toBe(getAdminErrorMessage(new TypeError('Failed to fetch')))
  })
})
