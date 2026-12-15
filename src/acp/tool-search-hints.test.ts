/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { BrowserExecutionEnv, rankTools } from '@shared/agent-core'
import { createBrowserCodingTools } from '@shared/agent-core/coding-tools'
import { renderHtmlTool } from '@/artifacts/render-html-tool'
import { createOfficeScriptTool } from '@/office/office-script-tool'
import { createSkillManagementTools } from '@/skills/skill-management-tools'
import { describeToolCapabilities, withSearchKeywords } from './tool-search-hints'

/** Every built-in tool a searching model can load, with its real description. */
const catalog = withSearchKeywords([
  ...createBrowserCodingTools(new BrowserExecutionEnv({ cwd: '/workspace' }), { cwd: '/workspace' }),
  renderHtmlTool,
  createOfficeScriptTool(),
  ...Object.entries(createSkillManagementTools({ db: {} as never, chatThreadId: 'thread' })).map(([name, tool]) => ({
    name,
    description: tool.description ?? '',
  })),
])

type QueryCase = readonly [query: string, acceptable: readonly string[]]

/** Whether a search for `query` loads one of the acceptable tools. */
const loads = ([query, acceptable]: QueryCase): boolean =>
  rankTools(query, catalog).some(({ name }) => acceptable.includes(name))

/** Queries the keywords were tuned against, phrased the way a small model searches. */
const tunedQueries: readonly QueryCase[] = [
  ['run shell command', ['bash']],
  ['execute a terminal command', ['bash']],
  ['list files in a folder', ['bash']],
  ['count lines in a file', ['bash', 'read']],
  ['run a python script', ['bash']],
  ['compute a sum over a csv', ['bash']],
  ['look at what is in a file', ['read']],
  ['open the attachment', ['read', 'bash']],
  ['save text to a file', ['write']],
  ['change a line in a file', ['edit']],
  ['fix a typo in my notes', ['edit']],
  ['create a button with click counter', ['render_html']],
  ['build a little webpage', ['render_html']],
  ['make an interactive chart', ['render_html']],
  ['show a visual demo', ['render_html']],
  ['draw a diagram', ['render_html']],
  ['make a slide deck', ['run_office_script']],
  ['create a presentation', ['run_office_script']],
  ['make a spreadsheet', ['run_office_script']],
  ['export to excel', ['run_office_script']],
  ['write a docx report', ['run_office_script']],
  ['create a Word document', ['run_office_script']],
  ['save these instructions so you remember them', ['create_skill']],
  ['make a reusable prompt', ['create_skill']],
  ['remove my haiku skill', ['delete_skill']],
  ['rename a skill', ['update_skill']],
  ['which skills do I have', ['list_skills']],
  ['edit my skill instructions', ['update_skill', 'get_skill']],
  ['show me the haiku skill', ['view_skill', 'get_skill']],
]

/** Written before the keywords were tuned and never tuned against: the honest robustness number. */
const heldOutQueries: readonly QueryCase[] = [
  ['print the current directory', ['bash']],
  ['find all TODO comments', ['bash']],
  ['unzip and inspect the uploaded data', ['bash', 'read']],
  ['what does the attached log say', ['read', 'bash']],
  ['jot this down in a text file', ['write']],
  ['append a sentence to notes.md', ['edit', 'write', 'bash']],
  ['mock up a landing page', ['render_html']],
  ['build a calculator I can click', ['render_html']],
  ['plot my monthly expenses', ['render_html', 'run_office_script', 'bash']],
  ['put this table in a workbook', ['run_office_script']],
  ['turn this outline into slides', ['run_office_script']],
  ['make a memo document', ['run_office_script']],
  ['teach yourself to always reply formally next time', ['create_skill']],
  ['get rid of the haiku skill', ['delete_skill']],
  ['what custom skills exist', ['list_skills']],
  ['tweak my standup skill', ['update_skill', 'get_skill']],
]

describe('built-in tool search', () => {
  it('loads the right tool for the queries the keywords were tuned against', () => {
    expect(tunedQueries.filter((query) => !loads(query)).map(([query]) => query)).toEqual([])
  })

  it('loads the right tool for most held-out queries', () => {
    const misses = heldOutQueries.filter((query) => !loads(query)).map(([query]) => query)
    // Measured when written: 10/16 load directly. Most misses match nothing, and
    // search_tools then lists every tool so the model asks again by exact name.
    // Lower this as matching improves; never raise it to pass.
    expect(misses.length).toBeLessThanOrEqual(6)
  })

  it('gives every built-in tool a capability phrase', () => {
    expect(describeToolCapabilities(catalog.map(({ name }) => name))).not.toContain('use ')
  })
})

describe('describeToolCapabilities', () => {
  it('joins distinct phrases into one sentence fragment', () => {
    expect(describeToolCapabilities(['render_html'])).toBe('render HTML pages')
    expect(describeToolCapabilities(['bash', 'render_html'])).toBe('run shell commands and render HTML pages')
    expect(describeToolCapabilities(['read', 'write', 'bash', 'create_skill'])).toBe(
      'read, write and edit workspace files, run shell commands, and create or manage skills',
    )
    expect(describeToolCapabilities(['weather'])).toBe('use weather')
  })
})
