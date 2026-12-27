/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { describe, expect, it } from 'bun:test'
import {
  mcpServerItemId,
  newConnectionItemId,
  newMcpServerItemId,
  newProviderConnectionItemId,
  parseConnectionItemId,
  providerConnectionItemId,
} from './org-connection-ids'

describe('parseConnectionItemId', () => {
  it('reads every id the page makes', () => {
    expect(parseConnectionItemId(newConnectionItemId)).toEqual({ kind: 'picker' })
    expect(parseConnectionItemId(newMcpServerItemId)).toEqual({ kind: 'new-mcp' })
    expect(parseConnectionItemId(newProviderConnectionItemId('custom'))).toEqual({
      kind: 'new-provider',
      provider: 'custom',
    })
    expect(parseConnectionItemId(providerConnectionItemId('c1'))).toEqual({ kind: 'provider', id: 'c1' })
    expect(parseConnectionItemId(mcpServerItemId('s:1'))).toEqual({ kind: 'mcp', id: 's:1' })
  })

  it('opens nothing for an id it does not know, or a kind with no id', () => {
    for (const itemId of ['c1', 'provider:', 'mcp:', 'group:g1']) {
      expect(parseConnectionItemId(itemId)).toBeNull()
    }
  })
})
