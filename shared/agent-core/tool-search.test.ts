/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { createToolSearchTool, rankTools, shouldSearchTools } from './tool-search.ts'

const tools = [
  { name: 'bash', description: 'Run a shell command in the workspace and return its output.' },
  { name: 'read', description: 'Read a file from the workspace.' },
  { name: 'write', description: 'Create or overwrite a file in the workspace.' },
  { name: 'edit', description: 'Replace an exact span of text within a file.' },
  { name: 'render_html', description: 'Render an HTML page or interactive artifact for the user.' },
  { name: 'run_office_script', description: 'Create or edit Word documents, spreadsheets and slide decks.' },
  { name: 'create_skill', description: 'Create a new skill with instructions the user can reuse.' },
]

const names = (query: string): string[] => rankTools(query, tools).map(({ name }) => name)

describe('rankTools', () => {
  it('puts a tool named exactly in the query first', () => {
    expect(names('edit')[0]).toBe('edit')
    expect(names('render_html')[0]).toBe('render_html')
    expect(names('read write').slice(0, 2).sort()).toEqual(['read', 'write'])
  })

  it('finds tools from a plain description of the task', () => {
    expect(names('run a shell command')[0]).toBe('bash')
    expect(names('make an HTML page')[0]).toBe('render_html')
    expect(names('build a spreadsheet')[0]).toBe('run_office_script')
    expect(names('save a new skill')[0]).toBe('create_skill')
  })

  it('matches plurals and word prefixes', () => {
    expect(names('files')).toContain('read')
    expect(names('spread')[0]).toBe('run_office_script')
  })

  it('ignores filler words, so a query of only filler matches nothing', () => {
    expect(names('I want to use a tool')).toEqual([])
  })

  it('returns at most the limit, best first', () => {
    expect(rankTools('file', tools, 2)).toHaveLength(2)
  })
})

describe('shouldSearchTools', () => {
  it('never searches when the window is unknown', () => {
    expect(shouldSearchTools(0, 50_000)).toBe(false)
  })

  it('searches only when every tool would leave no room for history', () => {
    // The built-in agent's prompt and tools were about 9.4K tokens when this was written.
    expect(shouldSearchTools(16_384, 9_400)).toBe(true)
    expect(shouldSearchTools(32_768, 9_400)).toBe(false)
    expect(shouldSearchTools(200_000, 9_400)).toBe(false)
  })
})

describe('createToolSearchTool', () => {
  const execute = async (query: string) => {
    const tool = createToolSearchTool(() => tools, 'run shell commands')
    return tool.execute('call-1', { query }, undefined, undefined)
  }

  it('loads the matches and lists them for the model', async () => {
    const result = await execute('run a shell command')
    expect(result.details.loaded[0]).toBe('bash')
    expect(result.content[0]).toMatchObject({ type: 'text' })
    expect((result.content[0] as { text: string }).text).toContain('- bash: Run a shell command')
  })

  it('loads nothing and lists every tool with its purpose when nothing matches, so the model can pick by name', async () => {
    const result = await execute('zzz')
    const text = (result.content[0] as { text: string }).text
    expect(result.details.loaded).toEqual([])
    expect(text).toContain('- bash: Run a shell command in the workspace and return its output.')
    expect(text).toContain('- create_skill: Create a new skill')
    expect(text).toContain('Call search_tools again with the exact names')
    expect((await execute('render_html')).details.loaded[0]).toBe('render_html')
  })

  it('loads only the matches the caller admits and tells the model the rest found no room', async () => {
    const tool = createToolSearchTool(
      () => tools,
      'run shell commands',
      (names) => names.filter((name) => name !== 'bash'),
    )
    const result = await tool.execute('call-1', { query: 'bash read' }, undefined, undefined)
    const text = (result.content[0] as { text: string }).text
    expect(result.details.loaded).toEqual(['read'])
    expect(text).toContain('- read: Read a file')
    expect(text).not.toContain('- bash:')
    expect(text).toContain("Not loaded, because this model's context window has no room left for them: bash.")
  })

  it('says in its description what the deferred tools unlock', () => {
    expect(createToolSearchTool(() => tools, 'run shell commands').description).toContain(
      'Call this first whenever you need to run shell commands.',
    )
  })

  it('reads the catalog on every call, so it follows tool refreshes', async () => {
    const catalog = { current: tools.slice(0, 1) }
    const tool = createToolSearchTool(() => catalog.current, 'read files')
    expect((await tool.execute('a', { query: 'read' }, undefined, undefined)).details.loaded).toEqual([])
    catalog.current = tools
    expect((await tool.execute('b', { query: 'read' }, undefined, undefined)).details.loaded[0]).toBe('read')
  })
})
