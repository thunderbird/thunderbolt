/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Requests to rank built-in tools against, shared by the ranking tests and
 * `bun run eval:tool-rankers`. Each case names the tools that would be a right pick.
 */

import { BrowserExecutionEnv } from '@shared/agent-core'
import { createBrowserCodingTools } from '@shared/agent-core/coding-tools'
import { renderHtmlTool } from '@/artifacts/render-html-tool'
import { createOfficeScriptTool } from '@/office/office-script-tool'
import { createSkillManagementTools } from '@/skills/skill-management-tools'
import { withSearchKeywords } from './tool-search-hints'

/** Every built-in tool a searching model can load, with its real description. */
export const toolRankingCatalog = withSearchKeywords([
  ...createBrowserCodingTools(new BrowserExecutionEnv({ cwd: '/workspace' }), { cwd: '/workspace' }),
  renderHtmlTool,
  createOfficeScriptTool(),
  ...Object.entries(createSkillManagementTools({ db: {} as never, chatThreadId: 'thread' })).map(([name, tool]) => ({
    name,
    description: tool.description ?? '',
  })),
])

export type QueryCase = readonly [query: string, acceptable: readonly string[]]

/** Queries the keywords were tuned against, phrased the way a small model searches. */
export const tunedQueries: readonly QueryCase[] = [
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
export const heldOutQueries: readonly QueryCase[] = [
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

/**
 * Whole user messages, as a ranker sees them before a send, unlike the search
 * queries above. Written without tuning either ranker against them.
 */
export const userRequests: readonly QueryCase[] = [
  ['Run the shell command `echo tool-search-ok` and tell me what it printed.', ['bash']],
  ['Can you count how many rows are in the spreadsheet I attached?', ['bash', 'read']],
  ['Work out exactly, by actually running it, how many characters are in thunderbolt-eval-2026.', ['bash']],
  ['Save a file called notes.txt with the text "remember the milk".', ['write']],
  ['Open notes.txt and tell me what it says.', ['read', 'bash']],
  ['In notes.txt, change "milk" to "oat milk".', ['edit']],
  ['Build me a calculator I can click on.', ['render_html']],
  ['Make an HTML page with a button that counts clicks.', ['render_html']],
  ['Can you show me a bar chart of these numbers: 3, 7, 2, 9?', ['render_html']],
  ['I need a little to-do list app with checkboxes.', ['render_html']],
  ['Turn this outline into slides: Q1 goals, hiring plan, budget.', ['run_office_script']],
  ['Write a one-page Word document summarizing our meeting.', ['run_office_script']],
  ['Put these expenses into an Excel workbook with a total row.', ['run_office_script']],
  ['From now on I want formal replies in every chat. Teach yourself that so it sticks.', ['create_skill']],
  ['Save a new skill named "haiku-mode" whose instructions say to always answer in haiku form.', ['create_skill']],
  ['Delete the haiku-mode skill, I don’t need it anymore.', ['delete_skill']],
  ['What skills have I set up?', ['list_skills']],
  ['Update my standup skill so it also asks about blockers.', ['update_skill', 'get_skill']],
]

/**
 * Whole user messages written before the keywords were last tuned and never
 * tuned against: requests that describe the result they want rather than a tool.
 * Their score is the honest estimate of how preloading handles new phrasings.
 */
export const freshRequests: readonly QueryCase[] = [
  ['Make me a little game where I guess a number between 1 and 100.', ['render_html']],
  ['Can you create a countdown timer to New Year I can keep open?', ['render_html']],
  ['Show my weekly steps as a line graph: 4k, 6k, 8k, 5k, 9k, 7k, 10k.', ['render_html']],
  ['I want a tip calculator where I type the bill and pick a percentage.', ['render_html']],
  ['How many words are in the essay I uploaded?', ['bash', 'read']],
  ['Sort the names in names.txt alphabetically and remove duplicates.', ['bash']],
  ['What is the average of the price column in the attached CSV?', ['bash', 'read']],
  ['Generate 10 random passwords for me by running some code.', ['bash']],
  ['Make a budget spreadsheet with rent, food and travel.', ['run_office_script']],
  ['Draft a cover letter I can download and edit in Word.', ['run_office_script']],
  ['Create a five-slide pitch for my bakery.', ['run_office_script']],
  ['Remember that whenever I ask for code you should use TypeScript.', ['create_skill']],
  ['Show me the instructions of my meeting-notes skill.', ['get_skill', 'view_skill']],
  ['Rename my standup skill to daily-standup.', ['update_skill']],
  ['Make a note in todo.md that I need to call the bank.', ['write', 'edit']],
  ['Fix the typo "teh" in draft.txt.', ['edit']],
]

/** Requests that need no tool: a ranker should load nothing for them. */
export const plainQuestions: readonly string[] = [
  'What is the capital of France?',
  'Explain in two sentences why the sky is blue.',
  'hi',
  'Thanks, that was helpful!',
  'Translate "good morning" into Spanish.',
  'What is 17 times 23?',
  'Summarize the plot of Hamlet in three sentences.',
  'Give me three name ideas for a coffee shop.',
  'What does HTTP stand for?',
  'Write a short poem about autumn.',
  'How do I make a good cup of tea?',
  'Is a tomato a fruit or a vegetable?',
]
