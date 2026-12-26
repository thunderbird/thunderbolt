/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, mock } from 'bun:test'
import { createComputerUseTools } from './tools'
import type { ComputerApprovalOutcome } from './approval'
import type { ComputerOperation } from './connection'

const connection = { generation: 1, origin: 'https://localhost:8000' }
const rootId = 'root_test'
const stateId = 'state_test'
const snapshot = { root_id: rootId, state_id: stateId, nodes: [{ ref: '@e1', actions: ['press'] }] }
const roots = {
  roots: [
    {
      root_id: rootId,
      kind: 'window',
      app_name: 'Notes',
      title: 'Test document',
      capabilities: ['semantic_observe', 'visual_observe'],
    },
  ],
}
const screenshot = { root_id: rootId, state_id: stateId, width: 100, height: 50, image: 'cG5n' }
const options = { toolCallId: 'call', messages: [] }
const setup = (allowScreenshots = true) => {
  let elapsed = 0
  const advance = (ms: number) => {
    elapsed += ms
  }
  const approve = mock(async (): Promise<ComputerApprovalOutcome> => 'allowed')
  const isCurrent = mock(() => true)
  let snapshotCount = 0
  const request = mock(async (_generation: number, operation: ComputerOperation): Promise<unknown> => {
    if (operation.kind === 'windows') {
      return roots
    }
    if (operation.kind === 'snapshot') {
      snapshotCount++
      return snapshotCount === 1 ? snapshot : { ...snapshot, state_id: 'state_after' }
    }
    if (operation.kind === 'revalidate_snapshot') {
      return { root_id: rootId, state_id: 'state_fresh' }
    }
    if (operation.kind === 'screenshot') {
      return screenshot
    }
    return { status: 'reported', operation: operation.kind }
  })
  const tools = createComputerUseTools({
    chatThreadId: 'thread',
    connection,
    allowScreenshots,
    approve,
    request,
    isCurrent,
    now: () => elapsed,
  })
  const execute = (name: string, input: unknown, abortSignal?: AbortSignal) =>
    tools[name]!.execute!(input, { ...options, abortSignal })
  return { tools, execute, approve, request, isCurrent, advance }
}

describe('local computer use tools', () => {
  it('requires separate approval for observation and action; consumes the state', async () => {
    const { execute, approve, request } = setup()
    expect(await execute('computer_press', { state_id: stateId, node_ref: '@e1' })).toMatchObject({ status: 'not_run' })
    expect(request).not.toHaveBeenCalled()
    await execute('computer_list_windows', {})
    expect(await execute('computer_inspect', { root_id: rootId })).toMatchObject(snapshot)
    expect(await execute('computer_press', { state_id: stateId, node_ref: '@e1' })).toMatchObject({
      status: 'reported',
    })
    expect(approve).toHaveBeenCalledTimes(3)
    expect(request).toHaveBeenNthCalledWith(3, 1, { kind: 'press', state_id: stateId, node_ref: '@e1' })
    expect(request).toHaveBeenLastCalledWith(1, { kind: 'snapshot', root_id: rootId })
    expect(await execute('computer_press', { state_id: stateId, node_ref: '@e1' })).toMatchObject({ status: 'not_run' })
    expect(request).toHaveBeenCalledTimes(4)
  })

  it('finds and inspects one exact app match, then presses and verifies with two approvals', async () => {
    const { execute, approve, request } = setup()
    request.mockResolvedValueOnce({
      roots: [
        ...roots.roots,
        { ...roots.roots[0], root_id: 'root_other', app_name: 'Mail', title: 'Unrelated private title' },
      ],
    })
    const found = await execute('computer_find_and_inspect', { app_name: 'notes' })
    expect(found).toMatchObject({ status: 'observed', roots: roots.roots, observation: snapshot })
    expect(JSON.stringify(found)).not.toContain('Unrelated private title')
    expect(approve).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledTimes(2)
    expect(await execute('computer_inspect', { root_id: 'root_other' })).toMatchObject({ status: 'not_run' })
    expect(await execute('computer_press', { state_id: stateId, node_ref: '@e1' })).toMatchObject({
      status: 'reported',
      observation: { state_id: 'state_after', root_id: rootId },
      verification: { status: 'observed' },
    })
    expect(approve).toHaveBeenCalledTimes(2)
    expect(request).toHaveBeenCalledTimes(4)
  })

  it('does not auto-inspect ambiguous windows or broaden an unmatched app request', async () => {
    const { execute, approve, request } = setup()
    request.mockResolvedValueOnce({
      roots: [...roots.roots, { ...roots.roots[0], root_id: 'root_second', title: 'Other Notes window' }],
    })
    expect(await execute('computer_find_and_inspect', { app_name: 'Notes' })).toMatchObject({ status: 'ambiguous' })
    expect(request).toHaveBeenCalledTimes(1)
    expect(await execute('computer_find_and_inspect', { app_name: 'Note' })).toMatchObject({
      status: 'not_found',
      roots: [],
    })
    expect(request).toHaveBeenCalledTimes(2)
    expect(approve).toHaveBeenCalledTimes(2)
  })

  it('chooses one same-process, same-bounds root for an explicitly app-level operation without inventing a window count', async () => {
    const { execute, request, approve } = setup()
    const a = {
      ...roots.roots[0],
      pid: 12,
      focused: false,
      active: false,
      transient: false,
      bounds: { x: 10, y: 20, width: 600, height: 500 },
    }
    const b = { ...a, root_id: 'root_second', title: 'Other tab' }
    const c = { ...a, root_id: 'root_third', title: 'Third tab' }
    request.mockResolvedValueOnce({ roots: [a, b, c], truncated: false })
    const result = await execute('computer_find_and_inspect', { app_name: 'Notes', app_level: true })
    expect(result).toMatchObject({
      status: 'observed',
      selection_reason: 'app_level_same_process_and_bounds',
      matching_accessibility_root_count: 3,
      roots: [a],
      observation: snapshot,
    })
    expect(JSON.stringify(result)).not.toContain('Other tab')
    expect(approve).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenLastCalledWith(1, { kind: 'snapshot', root_id: rootId })
    expect(await execute('computer_inspect', { root_id: 'root_second' })).toMatchObject({ status: 'not_run' })
  })

  it('never collapses same-bounds roots for a content-specific or unspecified selection', async () => {
    const { execute, request } = setup()
    const a = { ...roots.roots[0], pid: 12, bounds: { x: 10, y: 20, width: 600, height: 500 } }
    request.mockResolvedValueOnce({ roots: [a, { ...a, root_id: 'root_second' }] })
    expect(await execute('computer_find_and_inspect', { app_name: 'Notes' })).toMatchObject({ status: 'ambiguous' })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('prefers a uniquely focused root for an app-level task, without guessing when bounds or processes differ', async () => {
    const { execute, request } = setup()
    const a = { ...roots.roots[0], pid: 12, bounds: { x: 10, y: 20, width: 600, height: 500 } }
    request.mockResolvedValueOnce({ roots: [a, { ...a, root_id: 'root_second', bounds: { ...a.bounds, x: 100 } }] })
    expect(await execute('computer_find_and_inspect', { app_name: 'Notes', app_level: true })).toMatchObject({
      status: 'ambiguous',
    })
    request.mockResolvedValueOnce({ roots: [a, { ...a, root_id: 'root_second', pid: 13 }] })
    expect(await execute('computer_find_and_inspect', { app_name: 'Notes', app_level: true })).toMatchObject({
      status: 'ambiguous',
    })
    request.mockResolvedValueOnce({
      roots: [
        { ...a, focused: true },
        { ...a, root_id: 'root_second' },
      ],
    })
    expect(await execute('computer_find_and_inspect', { app_name: 'Notes', app_level: true })).toMatchObject({
      status: 'observed',
      selection_reason: 'focused_or_active',
    })
    expect(request).toHaveBeenLastCalledWith(1, { kind: 'snapshot', root_id: rootId })
  })

  it('does not inspect an apparently unique root when discovery was truncated', async () => {
    const { execute, request } = setup()
    request.mockResolvedValueOnce({ ...roots, truncated: true })
    expect(await execute('computer_find_and_inspect', { app_name: 'Notes', app_level: true })).toMatchObject({
      status: 'ambiguous',
    })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('stops the discovery chain before inspection when the user cancels', async () => {
    const { execute, request } = setup()
    const controller = new AbortController()
    request.mockImplementationOnce(async () => {
      controller.abort()
      return roots
    })
    expect(await execute('computer_find_and_inspect', { app_name: 'Notes' }, controller.signal)).toMatchObject({
      status: 'not_run',
    })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('does not replay a mutation if post-press inspection fails', async () => {
    const { execute, approve, request } = setup()
    await execute('computer_find_and_inspect', { app_name: 'Notes' })
    request.mockResolvedValueOnce({ status: 'reported' })
    request.mockRejectedValueOnce(new Error('Window closed'))
    expect(await execute('computer_press', { state_id: stateId, node_ref: '@e1' })).toMatchObject({
      status: 'reported',
      verification: { status: 'unavailable' },
    })
    expect(request).toHaveBeenCalledTimes(4)
    expect(approve).toHaveBeenCalledTimes(2)
    expect(await execute('computer_press', { state_id: stateId, node_ref: '@e1' })).toMatchObject({ status: 'not_run' })
    expect(request).toHaveBeenCalledTimes(4)
  })

  it('does not inspect again if stopped during press dispatch', async () => {
    const { execute, request } = setup()
    await execute('computer_find_and_inspect', { app_name: 'Notes' })
    const controller = new AbortController()
    request.mockImplementationOnce(async () => {
      controller.abort()
      return { status: 'reported' }
    })
    expect(await execute('computer_press', { state_id: stateId, node_ref: '@e1' }, controller.signal)).toMatchObject({
      status: 'unknown',
    })
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('never calls the controller after denial, even if the model retries', async () => {
    const { execute, approve, request } = setup()
    approve.mockResolvedValueOnce('declined')
    expect(await execute('computer_list_windows', {})).toMatchObject({ status: 'not_run' })
    expect(await execute('computer_inspect', { root_id: rootId })).toMatchObject({ status: 'not_run' })
    expect(request).not.toHaveBeenCalled()
    expect(approve).toHaveBeenCalledTimes(1)
  })

  it('distinguishes a busy permission request from a refusal and permits a later approved call', async () => {
    const { execute, approve, request } = setup()
    approve.mockResolvedValueOnce('busy')
    expect(await execute('computer_list_windows', {})).toMatchObject({
      status: 'not_run',
      message: expect.stringContaining('No approval was shown'),
    })
    expect(request).not.toHaveBeenCalled()
    await execute('computer_list_windows', {})
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('checks revocation and cancellation again after consent', async () => {
    const { execute, approve, request, isCurrent } = setup()
    approve.mockImplementationOnce(async () => {
      isCurrent.mockReturnValue(false)
      return 'allowed'
    })
    expect(await execute('computer_list_windows', {})).toMatchObject({ status: 'not_run' })
    expect(request).not.toHaveBeenCalled()
    isCurrent.mockReturnValue(true)
    const controller = new AbortController()
    approve.mockImplementationOnce(async () => {
      controller.abort()
      return 'allowed'
    })
    expect(await execute('computer_list_windows', {}, controller.signal)).toMatchObject({
      status: 'not_run',
    })
    expect(request).not.toHaveBeenCalled()
  })

  it('serializes calls and does not issue multiple simultaneous approvals', async () => {
    const { execute, request, approve } = setup()
    let answer: (allowed: ComputerApprovalOutcome) => void = () => {}
    approve.mockImplementationOnce(
      () =>
        new Promise<ComputerApprovalOutcome>((resolve) => {
          answer = resolve
        }),
    )
    const first = execute('computer_list_windows', {})
    expect(await execute('computer_inspect', { root_id: rootId })).toMatchObject({ status: 'not_run' })
    answer('allowed')
    await first
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('revalidates a long-awaited semantic action under the same approval and splits timings', async () => {
    const { execute, request, approve, advance } = setup()
    await execute('computer_list_windows', {})
    await execute('computer_inspect', { root_id: rootId })
    approve.mockImplementationOnce(async () => {
      advance(31_000)
      return 'allowed'
    })
    request.mockImplementationOnce(async () => {
      advance(500)
      return { root_id: rootId, state_id: 'state_fresh' }
    })
    request.mockImplementationOnce(async () => {
      advance(100)
      return { status: 'reported' }
    })
    expect(await execute('computer_press', { state_id: stateId, node_ref: '@e1' })).toMatchObject({
      status: 'reported',
      computer_use_timing: { approvalMs: 31_000, controllerMs: 600, refreshed: true },
    })
    expect(approve).toHaveBeenCalledTimes(3)
    expect(request).toHaveBeenNthCalledWith(3, 1, { kind: 'revalidate_snapshot', state_id: stateId, node_ref: '@e1' })
    expect(request).toHaveBeenNthCalledWith(4, 1, { kind: 'press', state_id: 'state_fresh', node_ref: '@e1' })
    expect(request).toHaveBeenLastCalledWith(1, { kind: 'snapshot', root_id: rootId })
  })

  it('does not dispatch if the target changed during revalidation', async () => {
    const { execute, request, advance } = setup()
    await execute('computer_list_windows', {})
    await execute('computer_inspect', { root_id: rootId })
    advance(25_000)
    request.mockRejectedValueOnce(new Error('target changed'))
    expect(await execute('computer_press', { state_id: stateId, node_ref: '@e1' })).toMatchObject({ status: 'not_run' })
    expect(request).toHaveBeenCalledTimes(3)
    expect(request).toHaveBeenLastCalledWith(1, { kind: 'revalidate_snapshot', state_id: stateId, node_ref: '@e1' })
  })

  it('does not dispatch when the turn stops during revalidation', async () => {
    const { execute, request, advance } = setup()
    await execute('computer_list_windows', {})
    await execute('computer_inspect', { root_id: rootId })
    advance(25_000)
    const controller = new AbortController()
    request.mockImplementationOnce(async () => {
      controller.abort()
      return { root_id: rootId, state_id: 'state_fresh' }
    })
    expect(await execute('computer_press', { state_id: stateId, node_ref: '@e1' }, controller.signal)).toMatchObject({
      status: 'not_run',
    })
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('does not retry an uncertain action against the previous screenshot', async () => {
    const { execute, request } = setup()
    await execute('computer_list_windows', {})
    await execute('computer_screenshot', { root_id: rootId })
    request.mockRejectedValueOnce(new Error('timed out'))
    expect(await execute('computer_click', { state_id: stateId, x: 10, y: 10 })).toMatchObject({ status: 'unknown' })
    expect(await execute('computer_click', { state_id: stateId, x: 10, y: 10 })).toMatchObject({ status: 'not_run' })
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('provides the screenshot to vision models as image content, not a base64 text dump', async () => {
    const { tools, execute } = setup()
    await execute('computer_list_windows', {})
    const output = await execute('computer_screenshot', { root_id: rootId })
    expect(
      await tools.computer_screenshot!.toModelOutput!({ toolCallId: 'call', input: { root_id: rootId }, output }),
    ).toEqual({
      type: 'content',
      value: [
        { type: 'text', text: JSON.stringify({ state_id: stateId, root_id: rootId, width: 100, height: 50 }) },
        { type: 'image-data', data: 'cG5n', mediaType: 'image/png' },
      ],
    })
    expect(await execute('computer_press', { state_id: stateId, node_ref: '@e1' })).toMatchObject({ status: 'not_run' })
  })

  it('omits visual tools for text-only models but keeps accessibility operations', () => {
    const { tools } = setup(false)
    expect(Object.keys(tools)).toEqual([
      'computer_find_and_inspect',
      'computer_list_windows',
      'computer_inspect',
      'computer_press',
      'computer_set_text',
    ])
  })
})
