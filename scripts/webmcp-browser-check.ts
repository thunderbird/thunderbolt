/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Runs the Mini App SDK's WebMCP contract suite in real Chrome, against native
 * WebMCP where the browser has it, so drift between our shim and the browser
 * shows up as a failing check instead of a broken app.
 *
 *   bun run test:webmcp:browser                    # Chrome for Testing Stable
 *   bun run test:webmcp:browser --channel canary   # Canary, where a new draft lands first
 *
 * `bun test` cannot do this: it runs on happy-dom, which has no WebMCP. So the
 * suite is bundled with `bun:test` mapped to a browser stand-in
 * (`webmcp-browser/bun-test.ts`) and run in a page served from 127.0.0.1,
 * which counts as a secure context. Chrome only exposes WebMCP with
 * `--enable-features=WebMCP`.
 *
 * Exit code 1 on a failed check. A skip (no native implementation of the draft
 * the SDK targets) exits 0 and says what the browser exposed instead, here and
 * in the GitHub job summary.
 */

import { existsSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { type BunPlugin } from 'bun'
import { chromium } from 'playwright'
import { getChromeExecutablePath, parseChannel } from './chrome'
import { type CheckResult, type CheckWindow, recordBeforeScript } from './webmcp-browser/surface'

const suites = ['contract', 'install'] as const

const channel = parseChannel(process.argv)
const executablePath = getChromeExecutablePath(undefined, channel)
if (!existsSync(executablePath)) {
  console.error(`Chrome for Testing ${channel} is not installed (${executablePath}).`)
  console.error(`Run \`bun run browsers:install --channel ${channel}\`.`)
  process.exit(1)
}

const bunTestInBrowser: BunPlugin = {
  name: 'bun-test-in-browser',
  setup: (build) => {
    build.onResolve({ filter: /^bun:test$/ }, () => ({ path: join(import.meta.dir, 'webmcp-browser/bun-test.ts') }))
  },
}

const bundle = await Bun.build({
  entrypoints: [join(import.meta.dir, 'webmcp-browser/page.ts')],
  target: 'browser',
  format: 'esm',
  plugins: [bunTestInBrowser],
})
if (!bundle.success || !bundle.outputs[0]) {
  console.error(bundle.logs)
  process.exit(1)
}
const pageScript = await bundle.outputs[0].text()

const html = `<!doctype html><meta charset="utf-8"><title>WebMCP contract</title>
<script>${recordBeforeScript}</script>
<script type="module" src="/page.js"></script>`

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: (request) =>
    new URL(request.url).pathname === '/page.js'
      ? new Response(pageScript, { headers: { 'Content-Type': 'text/javascript' } })
      : new Response(html, { headers: { 'Content-Type': 'text/html' } }),
})

/** One fresh page per suite: the install suite changes the globals the contract suite reads. */
const runSuite = async (browser: Awaited<ReturnType<typeof chromium.launch>>, suite: string) => {
  const page = await browser.newPage()
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  try {
    await page.goto(`http://127.0.0.1:${server.port}/?suite=${suite}`)
    await page.waitForFunction(() => 'webMcpChecks' in window, undefined, { timeout: 30_000 })
    const results = await page.evaluate(() => (window as unknown as CheckWindow).webMcpChecks)
    const errors: CheckResult[] = pageErrors.map((message) => ({
      name: `${suite}: uncaught page error`,
      status: 'fail',
      detail: message,
    }))
    return [...results, ...errors]
  } finally {
    await page.close()
  }
}

const symbol = { pass: '✓', fail: '✗', skip: '-' } as const

const summarize = (version: string, results: CheckResult[]): string => {
  const count = (status: CheckResult['status']) => results.filter((result) => result.status === status).length
  const rows = results
    .filter((result) => result.status !== 'pass')
    .map((result) => `| ${result.status} | ${result.name} | ${(result.detail ?? '').replaceAll('|', '\\|')} |`)
  return [
    `### WebMCP contract in Chrome ${channel} (${version})`,
    '',
    `${count('pass')} passed, ${count('fail')} failed, ${count('skip')} skipped.`,
    ...(rows.length > 0 ? ['', '| Status | Check | Detail |', '| --- | --- | --- |', ...rows] : []),
    '',
  ].join('\n')
}

const browser = await chromium.launch({ executablePath, args: ['--enable-features=WebMCP'] })
try {
  const version = browser.version()
  const results: CheckResult[] = []
  for (const suite of suites) {
    results.push(...(await runSuite(browser, suite)))
  }

  console.log(`WebMCP contract in Chrome ${channel} ${version}`)
  for (const result of results) {
    console.log(`  ${symbol[result.status]} ${result.name}${result.detail ? `\n      ${result.detail}` : ''}`)
  }
  const summary = summarize(version, results)
  console.log(`\n${summary.split('\n')[2]}`)
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary)
  }
  process.exitCode = results.some((result) => result.status === 'fail') ? 1 : 0
} finally {
  await browser.close()
  server.stop()
}
