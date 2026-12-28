/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { evaluate, interpolate, loadWorkflow, matchesPaths, type ExpressionContext } from './workflow-file'

type Step = { id?: string; uses?: string; if?: string; with?: { filters?: string; 'build-mode'?: string } }
type Job = { if: string; 'runs-on': string; steps: Step[]; strategy: { matrix: { language: string } } }

const { concurrency, jobs } = loadWorkflow<{
  concurrency: { group: string; 'cancel-in-progress': string }
  jobs: { changes: Job; analyze: Job; 'analyze-changed': Job }
}>('codeql.yml')
const changed = jobs['analyze-changed']
const gated = ['actions', 'python', 'rust', 'swift']

const filters = Bun.YAML.parse(jobs.changes.steps.find((step) => step.id === 'filter')?.with?.filters ?? '') as {
  [language: string]: string[]
}

/** The output of `changes` for a push that touches `file`: the names of the filters that match it. */
const languagesFor = (file: string) =>
  JSON.stringify(Object.keys(filters).filter((language) => matchesPaths(filters[language], file)))

/** The languages `analyze-changed` scans. */
const scanned = (context: ExpressionContext): string[] =>
  evaluate(changed.if, context) ? evaluate(changed.strategy.matrix.language, context) : []

describe('CodeQL language gate', () => {
  it.each([
    ['src-tauri/src/lib.rs', ['rust']],
    ['crates/thunderbolt-acp-client/Cargo.lock', ['rust']],
    ['scripts/demo-videos/render.py', ['python']],
    ['.github/workflows/ci.yml', ['actions']],
    ['src-tauri/plugins/tauri-plugin-passkey/ios/Sources/Passkey.swift', ['swift']],
    ['.github/workflows/codeql.yml', gated],
    ['src/app.tsx', []],
    ['docs/README.md', []],
  ])('on a push that touches %s, scans %p', (file, languages) => {
    const context = { 'github.event_name': 'push', 'needs.changes.outputs.languages': languagesFor(file) }
    expect(scanned(context)).toEqual(languages)
  })

  it('scans every language when nothing says which ones changed', () => {
    // The schedule and a manual run skip `changes`; a failed one has no output either.
    for (const event of ['schedule', 'workflow_dispatch', 'push', 'pull_request']) {
      expect(scanned({ 'github.event_name': event })).toEqual(gated)
    }
    expect(evaluate(jobs.changes.if, { 'github.event_name': 'schedule' })).toBe(false)
    expect(evaluate(jobs.changes.if, { 'github.event_name': 'workflow_dispatch' })).toBe(false)
  })

  it('scans JavaScript/TypeScript without looking at what changed', () => {
    expect(jobs.analyze).not.toHaveProperty('needs')
    for (const event of ['schedule', 'workflow_dispatch', 'push', 'pull_request']) {
      expect(evaluate(jobs.analyze.if, { 'github.event_name': event })).toBe(true)
    }
  })

  it('scans nothing on a draft or in a cancelled run', () => {
    const draft = { 'github.event_name': 'pull_request', 'github.event.pull_request.draft': true }
    expect(evaluate(jobs.changes.if, draft)).toBe(false)
    expect(evaluate(jobs.analyze.if, draft)).toBe(false)
    expect(scanned(draft)).toEqual([])
    expect(scanned({ 'github.event_name': 'push', 'cancelled()': true })).toEqual([])
  })

  it('names a filter after each gated language, since the filter names become the matrix', () => {
    expect(Object.keys(filters).sort()).toEqual(gated)
  })

  it('builds only Swift, on macOS', () => {
    const init = changed.steps.find((step) => step.with?.['build-mode'])
    const autobuild = changed.steps.find((step) => step.uses?.includes('/autobuild@'))
    for (const language of gated) {
      const context = { 'matrix.language': language }
      const isSwift = language === 'swift'
      expect(evaluate(changed['runs-on'], context)).toBe(isSwift ? 'macos-latest' : 'ubuntu-latest')
      expect(evaluate(init?.with?.['build-mode'] ?? '', context)).toBe(isSwift ? 'autobuild' : 'none')
      expect(evaluate(autobuild?.if ?? '', context)).toBe(isSwift)
    }
  })

  it('queues main per commit and pull requests per number', () => {
    const push = (sha: string) => interpolate(concurrency.group, { 'github.event_name': 'push', 'github.sha': sha })
    expect(push('a')).not.toBe(push('b'))
    const pullRequest = (sha: string) =>
      interpolate(concurrency.group, { 'github.event.pull_request.number': 7, 'github.sha': sha })
    expect(pullRequest('a')).toBe(pullRequest('b'))
  })
})
