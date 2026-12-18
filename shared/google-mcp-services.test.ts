/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { parseGoogleMcpServices } from './google-mcp-services'

describe('parseGoogleMcpServices', () => {
  it('defaults to mail and calendar when unset, matching what the old integration covered', () => {
    expect(parseGoogleMcpServices(undefined)).toEqual(['gmail', 'calendar'])
  })

  it('reads an empty value as no products', () => {
    expect(parseGoogleMcpServices('')).toEqual([])
  })

  it('trims, lower-cases and drops empty entries', () => {
    expect(parseGoogleMcpServices(' Gmail, DRIVE ,,calendar ')).toEqual(['gmail', 'drive', 'calendar'])
  })

  it('lists a repeated name once', () => {
    expect(parseGoogleMcpServices('gmail,gmail, GMAIL')).toEqual(['gmail'])
  })
})
