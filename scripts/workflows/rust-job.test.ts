/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { evaluate, loadWorkflow } from './workflow-file'

type Step = { name?: string; if?: string; run?: string }

const { jobs } = loadWorkflow<{ jobs: { rust: { steps: Step[] } } }>('ci.yml')

const stepNamed = (name: string) => {
  const step = jobs.rust.steps.find((candidate) => candidate.name === name)
  if (!step) {
    throw new Error(`The rust job has no step named "${name}"`)
  }
  return step
}

describe('system dependencies', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rust-job-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  // FAKE_SLOW makes `timeout` give up, as it does on a crawling mirror. Nothing here touches the machine.
  const stubs = {
    sudo: 'exec "$@"',
    timeout: '[ -z "$FAKE_SLOW" ] || exit 124\nshift\nexec "$@"',
    'apt-get': 'echo "apt-get $*" >> "$CALLS"',
    sed: 'echo "sed $*" >> "$CALLS"',
  }
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  }

  const install = (slow: string) => {
    const calls = join(dir, `calls-${slow || 'fast'}`)
    const { exitCode } = Bun.spawnSync(['bash', '-e', '-c', stepNamed('Install system dependencies').run ?? ''], {
      env: { PATH: `${dir}:${process.env.PATH}`, CALLS: calls, FAKE_SLOW: slow },
    })
    return { exitCode, calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [] }
  }

  it('downloads the packages, then installs them', () => {
    const { exitCode, calls } = install('')
    const packages = calls[2]?.replace('apt-get install -y ', '')
    expect(exitCode).toBe(0)
    expect(packages).toContain('libwebkit2gtk-4.1-dev')
    expect(calls).toEqual([
      'apt-get update',
      `apt-get install -y --download-only ${packages}`,
      `apt-get install -y ${packages}`,
    ])
  })

  it('drops the Azure mirror and still installs when the download is too slow', () => {
    const { exitCode, calls } = install('1')
    expect(exitCode).toBe(0)
    expect(calls).toEqual([
      'apt-get update',
      'sed -i /azure/d /etc/apt/apt-mirrors.txt',
      'apt-get update',
      expect.stringMatching(/^apt-get install -y libwebkit2gtk/),
    ])
  })
})

it('checks the ACP client crate only when it or the workflow changed', () => {
  const condition = stepNamed('Build and check ACP client crate').if ?? ''
  expect(evaluate(condition, { 'needs.detect-changes.outputs.acp-crate': 'true' })).toBe(true)
  expect(evaluate(condition, { 'needs.detect-changes.outputs.acp-crate': 'false' })).toBe(false)
})

describe('cargo build cache', () => {
  const saves = (ref: string, { hit = 'false', matched = '' }) =>
    evaluate(stepNamed('Save cargo build cache').if ?? '', {
      'github.ref': ref,
      'steps.cargo-build.outputs.cache-hit': hit,
      'steps.cargo-build.outputs.cache-matched-key': matched,
    })

  it('is saved by main for each new key', () => {
    expect(saves('refs/heads/main', {})).toBe(true)
    expect(saves('refs/heads/main', { matched: 'older' })).toBe(true)
    expect(saves('refs/heads/main', { hit: 'true', matched: 'same' })).toBe(false)
  })

  it('is saved by a pull request only when nothing matched', () => {
    expect(saves('refs/pull/7/merge', {})).toBe(true)
    expect(saves('refs/pull/7/merge', { matched: 'older' })).toBe(false)
    expect(saves('refs/pull/7/merge', { hit: 'true', matched: 'same' })).toBe(false)
  })
})
