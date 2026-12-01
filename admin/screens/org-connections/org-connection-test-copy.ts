/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { I18n, MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import type {
  OrgConnectionTestFailure,
  OrgConnectionTestResult,
  OrgMcpServerTestFailure,
} from '@shared/org-connections'
import { getAdminErrorMessage } from '../../api/error-messages'

const providerFailures: Record<OrgConnectionTestFailure, MessageDescriptor> = {
  auth: msg`The key was refused`,
  not_found: msg`Nothing answered at this address`,
  rate_limit: msg`The provider is limiting requests. Try again later.`,
  connection: msg`Could not reach the server`,
  blocked: msg`This address isn't allowed`,
  upstream_error: msg`The provider answered with an error`,
}

const mcpFailures: Record<OrgMcpServerTestFailure, MessageDescriptor> = {
  unauthorized: msg`The server refused the key`,
  connection: msg`Could not reach the server`,
  blocked: msg`This address isn't allowed`,
  protocol: msg`The server didn't answer as an MCP server`,
}

/** What a provider connection test showed: its outcome, or why the test itself failed. A `custom` pass proves only that the server answered. */
export const providerTestOutcome = (
  i18n: I18n,
  outcome: { result: OrgConnectionTestResult } | { error: unknown },
  isCustom: boolean,
) => {
  if ('error' in outcome) {
    return {
      ok: false,
      title: i18n._(msg`Could not test the connection`),
      description: i18n._(getAdminErrorMessage(outcome.error)),
    }
  }
  if (outcome.result.ok) {
    return { ok: true, title: i18n._(isCustom ? msg`Reached the server` : msg`Connection works`) }
  }
  return { ok: false, title: i18n._(providerFailures[outcome.result.reason]) }
}

/** Why a provider call made with the stored key failed, in words. */
export const providerTestFailureMessage = (i18n: I18n, reason: OrgConnectionTestFailure) =>
  i18n._(providerFailures[reason])

/** Why an MCP server test failed, in words. */
export const mcpTestFailureMessage = (i18n: I18n, reason: OrgMcpServerTestFailure) => i18n._(mcpFailures[reason])

/** A test mutation's outcome as the panel shows it, or null before it settles. */
export const providerTestMutationOutcome = (
  i18n: I18n,
  test: { isSuccess: boolean; isError: boolean; data?: OrgConnectionTestResult; error: unknown },
  isCustom: boolean,
) => {
  if (test.isSuccess && test.data) {
    return providerTestOutcome(i18n, { result: test.data }, isCustom)
  }
  return test.isError ? providerTestOutcome(i18n, { error: test.error }, isCustom) : null
}
