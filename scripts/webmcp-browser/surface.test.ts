/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'

import { describeSurface } from './surface'

const fns = (...names: string[]) => Object.fromEntries(names.map((name) => [name, () => {}]))

describe('describeSurface', () => {
  test('says when there is no native WebMCP at all', () => {
    expect(describeSurface({})).toBe('no native WebMCP: neither window.toolManager nor document.modelContext exists')
  })

  /** Chrome 159-161 with --enable-features=WebMCP. */
  test('names an earlier draft: registerTool on document.modelContext, no window.toolManager', () => {
    expect(describeSurface({ modelContext: fns('registerTool', 'getTools', 'executeTool') })).toBe(
      'an earlier WebMCP draft: no window.toolManager; document.modelContext with registerTool, getTools, executeTool',
    )
  })

  test('describes the split surface without calling it an earlier draft', () => {
    expect(describeSurface({ toolManager: fns('registerTool'), modelContext: fns('getTools', 'executeTool') })).toBe(
      'window.toolManager with registerTool; document.modelContext with getTools, executeTool',
    )
  })

  test('says which methods are missing from a partial implementation', () => {
    expect(describeSurface({ toolManager: {}, modelContext: {} })).toBe(
      'window.toolManager with no registerTool; document.modelContext with none of registerTool, getTools, executeTool',
    )
  })
})
