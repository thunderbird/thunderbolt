/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * How the built-in agent's own tools present themselves to a model that searches
 * for tools: a capability phrase for the system note and the `search_tools`
 * description, and keywords for the search. Small models describe the task
 * ("a little webpage", "a slide deck"), not the tool, so the keywords hold the
 * words a request uses that the tool's name and first sentence lack.
 *
 * When a built-in tool is added, give it an entry and a case in
 * `tool-search-hints.test.ts`; a tool with no entry is still searchable, by its
 * name and description alone.
 */

import type { SearchableTool } from '@shared/agent-core'

type ToolSearchHint = {
  /** What the tool lets the model do, as a phrase that follows "you can". */
  readonly capability: string
  readonly keywords: readonly string[]
}

const workspaceFiles = 'read, write and edit workspace files'
const manageSkills = 'create or manage skills'
const skillKeywords = ['skill', 'instructions', 'prompt', 'reusable', 'saved', 'library', 'workflow', 'template']

const toolSearchHints: Readonly<Record<string, ToolSearchHint>> = {
  bash: {
    capability: 'run shell commands',
    keywords: [
      'shell',
      'terminal',
      'command',
      'execute',
      'run',
      'script',
      'python',
      'compute',
      'calculate',
      'sum',
      'count',
      'grep',
      'search',
      'list',
      'folder',
      'directory',
      'csv',
      'data',
      'awk',
      'sed',
      'running',
      'code',
      'program',
      'find',
      'todo',
      'sort',
      'alphabetical',
      'duplicate',
      'unique',
      'random',
      'many',
      'character',
      'length',
      'average',
      'total',
    ],
  },
  read: {
    capability: workspaceFiles,
    keywords: ['read', 'open', 'view', 'look', 'contents', 'attach', 'upload', 'log', 'show', 'file', 'inspect'],
  },
  write: {
    capability: workspaceFiles,
    keywords: ['write', 'save', 'create', 'new', 'file', 'store', 'text'],
  },
  edit: {
    capability: workspaceFiles,
    keywords: ['edit', 'change', 'modify', 'replace', 'fix', 'typo', 'update', 'line', 'notes'],
  },
  render_html: {
    capability: 'render HTML pages',
    keywords: [
      'webpage',
      'website',
      'web',
      'site',
      'page',
      'html',
      'interactive',
      'button',
      'counter',
      'chart',
      'graph',
      'diagram',
      'visual',
      'visualization',
      'demo',
      'game',
      'animation',
      'app',
      'widget',
      'draw',
      'plot',
      'calculator',
      'converter',
      'countdown',
      'clock',
      'quiz',
      'tracker',
      'dashboard',
      'click',
      'checkbox',
    ],
  },
  run_office_script: {
    capability: 'create Word, Excel and PowerPoint files',
    keywords: [
      'word',
      'docx',
      'document',
      'report',
      'excel',
      'xlsx',
      'spreadsheet',
      'workbook',
      'sheet',
      'powerpoint',
      'pptx',
      'presentation',
      'slide',
      'deck',
      'office',
      'export',
    ],
  },
  create_skill: {
    capability: manageSkills,
    keywords: [
      ...skillKeywords,
      'create',
      'save',
      'remember',
      'new',
      'add',
      'teach',
      'always',
      'whenever',
      'preference',
    ],
  },
  get_skill: { capability: manageSkills, keywords: [...skillKeywords, 'read', 'get', 'details'] },
  view_skill: { capability: manageSkills, keywords: [...skillKeywords, 'show', 'view', 'open', 'display'] },
  list_skills: {
    capability: manageSkills,
    keywords: [...skillKeywords, 'list', 'which', 'all', 'have', 'exist', 'custom'],
  },
  update_skill: {
    capability: manageSkills,
    keywords: [...skillKeywords, 'update', 'change', 'edit', 'rename', 'modify'],
  },
  delete_skill: { capability: manageSkills, keywords: [...skillKeywords, 'delete', 'remove', 'forget', 'rid'] },
}

/**
 * Join what the given tools let the model do into one phrase, such as "run shell
 * commands, render HTML pages, and create or manage skills".
 *
 * @param toolNames - deferred built-in tool names; a tool with no hint is named as-is
 */
export const describeToolCapabilities = (toolNames: readonly string[]): string => {
  const phrases = [...new Set(toolNames.map((name) => toolSearchHints[name]?.capability ?? `use ${name}`))]
  return phrases.length <= 2 ? phrases.join(' and ') : `${phrases.slice(0, -1).join(', ')}, and ${phrases.at(-1)}`
}

/**
 * The tools as the search sees them, with each built-in tool's keywords added.
 *
 * @param tools - the deferred tools
 */
export const withSearchKeywords = <T extends SearchableTool>(tools: readonly T[]): (T & SearchableTool)[] =>
  tools.map((tool) => {
    const keywords = toolSearchHints[tool.name]?.keywords
    return keywords ? { ...tool, keywords } : tool
  })
