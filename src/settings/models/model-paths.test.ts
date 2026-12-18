/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { modelPanelPath, parseModelPanel } from './model-paths'

describe('model paths', () => {
  it.each([
    [null, '/settings/models'],
    [{ kind: 'add' } as const, '/settings/models/new'],
    [{ kind: 'detail', modelId: 'model-1' } as const, '/settings/models/model-1'],
    [{ kind: 'edit', modelId: 'model-1' } as const, '/settings/models/model-1/edit'],
  ])('round-trips %p through its URL', (panel, path) => {
    expect(modelPanelPath(panel)).toBe(path)
    expect(parseModelPanel(path.replace('/settings/models', ''))).toEqual(panel)
  })

  it('encodes ids that are not URL-safe', () => {
    const panel = { kind: 'detail', modelId: 'org/model 1' } as const
    expect(modelPanelPath(panel)).toBe('/settings/models/org%2Fmodel%201')
    expect(parseModelPanel('org%2Fmodel%201')).toEqual(panel)
  })

  it.each(['', '/', 'model-1/delete', 'model-1/edit/more'])('reads %p as the list', (subpath) => {
    expect(parseModelPanel(subpath)).toBeNull()
  })
})
