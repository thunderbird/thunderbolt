/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { describe, expect, it } from 'bun:test'
import { orgMcpServerTestStatus } from './org-mcp-server-test'

describe('orgMcpServerTestStatus', () => {
  it('is neutral while no test has run, so an unopened row never shows a failure', () => {
    expect(orgMcpServerTestStatus({ isFetching: false, data: undefined, error: null })).toBe('neutral')
  })

  it('is connecting while a test runs, even over an earlier result', () => {
    expect(orgMcpServerTestStatus({ isFetching: true, data: undefined, error: null })).toBe('connecting')
    expect(orgMcpServerTestStatus({ isFetching: true, data: { ok: true, tools: [] }, error: null })).toBe('connecting')
  })

  it('is connected when the test passed', () => {
    expect(orgMcpServerTestStatus({ isFetching: false, data: { ok: true, tools: ['echo'] }, error: null })).toBe(
      'connected',
    )
  })

  it('is an error when the server failed the test or the request did', () => {
    expect(
      orgMcpServerTestStatus({ isFetching: false, data: { ok: false, reason: 'unauthorized' }, error: null }),
    ).toBe('error')
    expect(orgMcpServerTestStatus({ isFetching: false, data: undefined, error: new Error('500') })).toBe('error')
  })

  it('is an error when a retry failed after an earlier pass', () => {
    expect(
      orgMcpServerTestStatus({ isFetching: false, data: { ok: true, tools: ['echo'] }, error: new Error('500') }),
    ).toBe('error')
  })
})
