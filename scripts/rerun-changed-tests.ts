/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { spawn } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { once } from 'node:events'
import { join, relative } from 'node:path'
import { createInterface } from 'node:readline'
import packageJson from '../package.json'

/** A CI test job whose changed test files get re-run five times on pull requests. */
export type Scope = 'frontend' | 'docker' | 'office' | 'backend' | 'qa'

/** Test files to run with `flags` from one working directory, as paths relative to it. */
export type TestGroup = { cwd: string; flags: string[]; files: string[] }

/** The flags and cwd of one `bun test` invocation, and repo-relative globs selecting the test files it runs. */
export type GroupRule = { cwd: string; flags: string[]; include: string[]; exclude?: string[] }

const testFile = '*.test.{ts,tsx,js,mjs}'
const officeScriptTest = 'src/**/office/office-script-*.test.ts'
const valueFlags = new Set(['--timeout', '--rerun-each'])

/** Turns one `bun test` path argument, relative to its cwd, into a glob: a directory covers its test files. */
const toGlob = (cwd: string, arg: string) => join(cwd, arg.endsWith('/') ? `${arg}**/${testFile}` : arg)

/** The flags a re-run keeps, so a test passes or fails in it as it does in the suite. */
const keptFlags = (tokens: string[]) =>
  tokens.filter(
    (token, i) =>
      token === '--timeout' ||
      tokens[i - 1] === '--timeout' ||
      token.startsWith('--parallel=') ||
      token === '--no-isolate',
  )

/**
 * Reads the `bun test` invocations of a package.json script (joined with `&&`) as group rules, so the
 * re-run selects exactly the files that script runs. An invocation with no path arguments covers its cwd.
 */
export const parseTestScript = (script: string): GroupRule[] =>
  script
    .split('&&')
    .map((segment) => segment.trim().split(/\s+/))
    .filter(([bin, command]) => bin === 'bun' && command === 'test')
    .map((tokens) => {
      const args = tokens.slice(2).filter((_token, i, all) => !valueFlags.has(all[i - 1] ?? ''))
      const cwd = args.find((arg) => arg.startsWith('--cwd='))?.slice('--cwd='.length) ?? '.'
      const paths = args.filter((arg) => !arg.startsWith('-'))
      const ignores = args
        .filter((arg) => arg.startsWith('--path-ignore-patterns='))
        .map((arg) => arg.slice('--path-ignore-patterns='.length).replace(/^'|'$/g, ''))
      return {
        cwd,
        flags: keptFlags(tokens),
        include: paths.length > 0 ? paths.map((path) => toGlob(cwd, path)) : [join(cwd, `**/${testFile}`)],
        exclude: ignores.map((pattern) => join(cwd, pattern)),
      }
    })

// Each scope mirrors what its CI step runs, so a file is re-run from the cwd (and bunfig preload) it
// normally runs under, with the flags it normally runs with. The rules are read from the package.json scripts
// themselves, except the backend's, whose CI step has no script.
const rules: Record<Scope, GroupRule[]> = {
  frontend: parseTestScript(packageJson.scripts['test:ci']),
  docker: parseTestScript(packageJson.scripts['test:docker']),
  // Its path argument is the start of a file name, which is not a glob.
  office: parseTestScript(packageJson.scripts['test:office:ci']).map((rule) => ({
    ...rule,
    include: [officeScriptTest],
  })),
  backend: [
    {
      cwd: 'backend',
      flags: ['--timeout', '3600000'],
      include: [`backend/src/**/${testFile}`],
      // Run once with retries in their own step; see the backend-checks job in ci.yml.
      exclude: ['backend/src/proxy/ws-e2e.test.ts', 'backend/src/haystack/routes.test.ts'],
    },
  ],
  qa: parseTestScript(packageJson.scripts['test:qa']),
}

/** Whether the repo-relative `file` matches at least one of the glob `patterns`. */
const matchesAny = (patterns: string[], file: string) => patterns.some((pattern) => new Bun.Glob(pattern).match(file))

/** Group the changed repo-relative paths that are test files in `scope` by the cwd they run from. */
export const selectChangedTests = (changedFiles: string[], scope: Scope): TestGroup[] =>
  rules[scope]
    .map(({ cwd, flags, include, exclude = [] }) => ({
      cwd,
      flags,
      files: changedFiles
        .filter((file) => matchesAny(include, file) && !matchesAny(exclude, file))
        .map((file) => relative(cwd, file)),
    }))
    .filter((group) => group.files.length > 0)

/** Two Bun --parallel workers exceeded 16 GiB on backend repeats. Separate processes use less memory. */
export const rerunShards = ({ cwd, files }: TestGroup) => (cwd === 'backend' && files.length > 1 ? ['1/2', '2/2'] : [])

/** Actions can't nest log groups from concurrent processes. Keep the error annotations clickable. */
export const shardLine = (shard: string, line: string) => {
  if (!line || line === '::endgroup::') {
    return
  }
  if (line.startsWith('::error ')) {
    return line
  }
  return `[${shard}] ${line.replace(/^::group::/, '')}`
}

/** Bun prints its seed at the end, which a step timeout can cut off. */
const runShard = async (cwd: string, args: string[], shard: string) => {
  const seed = randomInt(2 ** 32)
  console.log(`[${shard}] --seed=${seed}`)
  const child = spawn('bun', [...args, `--shard=${shard}`, `--seed=${seed}`], { cwd })
  for (const input of [child.stdout, child.stderr]) {
    createInterface({ input }).on('line', (line) => {
      const message = shardLine(shard, line)
      if (message) {
        console.log(message)
      }
    })
  }
  await once(child, 'close')
  return child.exitCode ?? 1
}

/** Narrows a CLI argument to a known `Scope`; undefined or unknown names are not scopes. */
const isScope = (value: string | undefined): value is Scope => value !== undefined && value in rules

if (import.meta.main) {
  const scope = process.argv[2]
  if (!isScope(scope)) {
    console.error(`Usage: bun scripts/rerun-changed-tests.ts <${Object.keys(rules).join('|')}>`)
    process.exit(2)
  }
  // A pull_request checkout is the merge commit, so its first parent is the base branch.
  const base = process.env.RERUN_BASE ?? 'HEAD^1'
  const changed = (await Bun.$`git diff --name-only --diff-filter=d ${base} HEAD`.text()).split('\n').filter(Boolean)
  const groups = selectChangedTests(changed, scope)
  if (groups.length === 0) {
    console.log(`No changed ${scope} test files.`)
    process.exit(0)
  }
  for (const group of groups) {
    const { cwd, flags, files } = group
    const args = ['test', ...flags, '--randomize', '--rerun-each', '5', ...files.map((file) => `./${file}`)]
    console.log(`Re-running 5x from ${cwd}:\n  ${files.join('\n  ')}`)
    const shards = rerunShards(group)
    const codes = shards.length
      ? await Promise.all(shards.map((shard) => runShard(cwd, args, shard)))
      : [(await Bun.$`bun ${args}`.cwd(cwd).nothrow()).exitCode]
    const failure = codes.find((code) => code !== 0)
    if (failure) {
      process.exit(failure)
    }
  }
}
