/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, mock, spyOn } from 'bun:test'
import type { IrohAcceptedLike, IrohConnectionLike } from '@/acp/iroh/types'
import { runAcceptLoop } from './iroh-listener'
import { answerApproval, requestApproval as realRequestApproval, type ApprovalResult } from './remote-approvals'

// The test preload fakes the clock, so drain microtasks instead of using setTimeout.
const tick = async () => {
  for (let i = 0; i < 25; i++) {
    await Promise.resolve()
  }
}

const fakeConnection = () => ({
  send: mock(async () => {}),
  readable: () => new ReadableStream(),
  close: mock(() => {}),
})

const setup = (options: { approved?: string[]; approval?: ApprovalResult } = {}) => {
  const approved = new Set(options.approved ?? [])
  const changeListeners = new Set<() => void>()
  const queue: IrohAcceptedLike[] = []
  let waiting: { resolve: (value: IrohAcceptedLike) => void; reject: (error: Error) => void } | null = null
  let listenerClosed = false

  const listener = {
    accept: () =>
      new Promise<IrohAcceptedLike>((resolve, reject) => {
        const next = queue.shift()
        if (next) {
          return resolve(next)
        }
        if (listenerClosed) {
          return reject(new Error('listener closed'))
        }
        waiting = { resolve, reject }
      }),
    close: mock(async () => {
      listenerClosed = true
      waiting?.reject(new Error('listener closed'))
    }),
  }
  const push = (remoteNodeId: string, connection: IrohConnectionLike) => {
    const item = { remoteNodeId, connection }
    if (waiting) {
      waiting.resolve(item)
      waiting = null
      return
    }
    queue.push(item)
  }
  const allowlist = {
    has: (nodeId: string) => approved.has(nodeId),
    add: mock((nodeId: string) => void approved.add(nodeId)),
    subscribe: (onChange: () => void) => {
      changeListeners.add(onChange)
      return () => changeListeners.delete(onChange)
    },
  }
  const revoke = (nodeId: string) => {
    approved.delete(nodeId)
    changeListeners.forEach((onChange) => onChange())
  }
  const requestApproval = mock<(nodeId: string, signal: AbortSignal) => Promise<ApprovalResult>>(
    async () => options.approval ?? 'denied',
  )
  const sessionEnds: (() => void)[] = []
  const serve = mock(() => new Promise<void>((resolve) => void sessionEnds.push(resolve)))
  const controller = new AbortController()
  const done = runAcceptLoop({ listener, allowlist, requestApproval, serve, signal: controller.signal })
  const failAccept = (error: Error) => waiting?.reject(error)
  return { listener, push, failAccept, allowlist, revoke, requestApproval, serve, sessionEnds, controller, done }
}

describe('runAcceptLoop', () => {
  it('serves an approved node without a prompt', async () => {
    const t = setup({ approved: ['a'] })
    const connection = fakeConnection()
    t.push('a', connection)
    await tick()
    expect(t.requestApproval).not.toHaveBeenCalled()
    expect(t.serve).toHaveBeenCalledWith(connection)
    t.controller.abort()
    await t.done
  })

  it('closes a denied node and adds nothing', async () => {
    const t = setup({ approval: 'denied' })
    const connection = fakeConnection()
    t.push('a', connection)
    await tick()
    expect(connection.close).toHaveBeenCalledWith('not approved in Thunderbolt')
    expect(t.allowlist.add).not.toHaveBeenCalled()
    expect(t.serve).not.toHaveBeenCalled()
    t.controller.abort()
    await t.done
  })

  it('adds and serves an allowed node', async () => {
    const t = setup({ approval: 'allowed' })
    const connection = fakeConnection()
    t.push('a', connection)
    await tick()
    expect(t.allowlist.add).toHaveBeenCalledWith('a')
    expect(t.serve).toHaveBeenCalledWith(connection)
    t.controller.abort()
    await t.done
  })

  it('closes a node that arrives while another prompt is pending', async () => {
    const t = setup({ approval: 'busy' })
    const connection = fakeConnection()
    t.push('a', connection)
    await tick()
    expect(connection.close).toHaveBeenCalledWith('approval already pending in Thunderbolt')
    expect(t.allowlist.add).not.toHaveBeenCalled()
    t.controller.abort()
    await t.done
  })

  it('does not block other accepts while a prompt is pending', async () => {
    const t = setup({ approved: ['b'] })
    t.requestApproval.mockImplementation(() => new Promise<ApprovalResult>(() => {}))
    t.push('a', fakeConnection())
    const approvedConnection = fakeConnection()
    t.push('b', approvedConnection)
    await tick()
    expect(t.serve).toHaveBeenCalledWith(approvedConnection)
    t.controller.abort()
    await t.done
  })

  it('closes an open session on revoke and prompts again next time', async () => {
    const t = setup({ approved: ['a'], approval: 'denied' })
    const first = fakeConnection()
    t.push('a', first)
    await tick()
    t.revoke('a')
    expect(first.close).toHaveBeenCalledWith('access revoked in Thunderbolt')

    const second = fakeConnection()
    t.push('a', second)
    await tick()
    expect(t.requestApproval).toHaveBeenCalledTimes(1)
    expect(second.close).toHaveBeenCalledWith('not approved in Thunderbolt')
    t.controller.abort()
    await t.done
  })

  it('on abort closes every session and the listener, and the loop exits', async () => {
    const t = setup({ approved: ['a', 'b'] })
    const one = fakeConnection()
    const two = fakeConnection()
    t.push('a', one)
    t.push('b', two)
    await tick()
    t.controller.abort()
    await t.done
    expect(one.close).toHaveBeenCalledWith('Thunderbolt MCP remote access turned off')
    expect(two.close).toHaveBeenCalledWith('Thunderbolt MCP remote access turned off')
    expect(t.listener.close).toHaveBeenCalledTimes(1)
  })

  it('closes a peer approved after the abort and does not add it', async () => {
    const t = setup()
    let allow: (result: ApprovalResult) => void = () => {}
    t.requestApproval.mockImplementation(() => new Promise<ApprovalResult>((resolve) => (allow = resolve)))
    const connection = fakeConnection()
    t.push('a', connection)
    await tick()
    t.controller.abort()
    allow('allowed')
    await t.done
    await tick()
    expect(connection.close).toHaveBeenCalledWith('Thunderbolt MCP remote access turned off')
    expect(t.allowlist.add).not.toHaveBeenCalled()
    expect(t.serve).not.toHaveBeenCalled()
  })

  it('tells a peer waiting on a prompt that access was turned off when the signal aborts', async () => {
    const t = setup()
    t.requestApproval.mockImplementation(realRequestApproval)
    const connection = fakeConnection()
    t.push('a', connection)
    await tick()
    t.controller.abort()
    await t.done
    await tick()
    expect(connection.close).toHaveBeenCalledWith('Thunderbolt MCP remote access turned off')
    expect(t.allowlist.add).not.toHaveBeenCalled()
    answerApproval('a', false)
  })

  it('closes every connection of a revoked node and keeps the rest tracked', async () => {
    const t = setup({ approved: ['a', 'b'] })
    const a1 = fakeConnection()
    const a2 = fakeConnection()
    const b = fakeConnection()
    t.push('a', a1)
    t.push('a', a2)
    t.push('b', b)
    await tick()
    t.revoke('a')
    expect(a1.close).toHaveBeenCalledWith('access revoked in Thunderbolt')
    expect(a2.close).toHaveBeenCalledWith('access revoked in Thunderbolt')
    expect(b.close).not.toHaveBeenCalled()
    t.controller.abort()
    await t.done
    expect(b.close).toHaveBeenCalledWith('Thunderbolt MCP remote access turned off')
  })

  it('keeps a second connection of the same node tracked when the first session ends', async () => {
    const t = setup({ approved: ['a'] })
    const first = fakeConnection()
    const second = fakeConnection()
    t.push('a', first)
    t.push('a', second)
    await tick()
    t.sessionEnds[0]()
    await tick()
    t.revoke('a')
    expect(second.close).toHaveBeenCalledWith('access revoked in Thunderbolt')
    t.controller.abort()
    await t.done
  })

  it('closes the connection when serve fails and keeps accepting', async () => {
    const t = setup({ approved: ['a'] })
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    t.serve.mockImplementationOnce(async () => {
      throw new Error('boom')
    })
    const broken = fakeConnection()
    t.push('a', broken)
    await tick()
    expect(broken.close).toHaveBeenCalledWith()
    const next = fakeConnection()
    t.push('a', next)
    await tick()
    expect(t.serve).toHaveBeenCalledWith(next)
    errorSpy.mockRestore()
    t.controller.abort()
    await t.done
  })

  it('on an accept failure closes every session and the listener, and rethrows', async () => {
    const t = setup({ approved: ['a'] })
    const connection = fakeConnection()
    t.push('a', connection)
    await tick()
    const outcome = t.done.then(
      () => 'resolved',
      (error: Error) => error.message,
    )
    t.failAccept(new Error('wasm trap'))
    expect(await outcome).toBe('wasm trap')
    expect(connection.close).toHaveBeenCalledWith('Thunderbolt MCP remote access turned off')
    expect(t.listener.close).toHaveBeenCalledTimes(1)
    t.revoke('a')
    expect(connection.close).toHaveBeenCalledTimes(1)
  })
})
