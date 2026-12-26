/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, spyOn } from 'bun:test'
import { McpToolError, withAccess } from './access'

const ready = async () => 'ready' as const

describe('withAccess', () => {
  it('turns a McpToolError into an error result', async () => {
    const run = withAccess(ready, async () => {
      throw new McpToolError('Chat not found')
    })
    expect(await run({})).toEqual({ isError: true, content: [{ type: 'text', text: 'Chat not found' }] })
  })

  it('logs an unexpected failure and keeps its text from the client', async () => {
    const log = spyOn(console, 'error').mockImplementation(() => {})
    const run = withAccess(ready, async () => {
      throw new Error('SELECT secret FROM t params: hunter2')
    })
    const result = await run({})
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).not.toContain('hunter2')
    expect(log).toHaveBeenCalled()
    log.mockRestore()
  })
})
