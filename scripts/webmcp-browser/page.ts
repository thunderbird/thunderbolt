/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The page side of `webmcp-browser-check.ts`. It runs one suite, named by the
 * `suite` query parameter, and leaves the results on `window.webMcpChecks`.
 *
 * - `contract`: the WebMCP contract suite against the shim, and against native
 *   WebMCP when this browser implements the draft the SDK targets.
 * - `install`: what the SDK does to the page it is imported into, given what
 *   the browser already had there.
 *
 * Importing the SDK installs its shim, so anything about the browser's own
 * globals comes from `window.webMcpBefore`, which an inline script records
 * before this module loads.
 */

import { describeWebMcpContract } from '../../miniapps/sdk/src/webmcp.contract'
import { createWebMcpShim, installWebMcp, nativeWebMcp, type ToolManager } from '../../miniapps/sdk/src/webmcp'
import { describe, expect, it, takeTestCases, type TestCase } from './bun-test'
import { describeSurface, type CheckResult, type CheckWindow, type WebMcpBefore } from './surface'

const checkWindow = window as unknown as CheckWindow

const caseTimeoutMs = 5_000

const runCase = async ({ name, run }: TestCase): Promise<CheckResult> => {
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error(`timed out after ${caseTimeoutMs}ms`)), caseTimeoutMs),
  )
  try {
    await Promise.race([run(), timeout])
    return { name, status: 'pass' }
  } catch (error) {
    return { name, status: 'fail', detail: error instanceof Error ? error.message : String(error) }
  }
}

/** Sequential: the native cases share one page-wide registry. */
const runRegistered = async (): Promise<CheckResult[]> => {
  const results: CheckResult[] = []
  for (const testCase of takeTestCases()) {
    results.push(await runCase(testCase))
  }
  return results
}

const contractSuite = async (): Promise<CheckResult[]> => {
  describeWebMcpContract('shim', () => ({ webMcp: createWebMcpShim(), cleanup: () => {} }))
  const native = nativeWebMcp()
  if (!native) {
    return [
      ...(await runRegistered()),
      { name: 'WebMCP contract: native', status: 'skip', detail: describeSurface(checkWindow.webMcpBefore) },
    ]
  }
  describeWebMcpContract('native', () => ({ webMcp: native, cleanup: () => {} }))
  return runRegistered()
}

const probeTool = {
  name: 'install_probe',
  naturalLanguageProperties: {
    description: 'Answers so the check can see the call arrive.',
    inputSchema: { type: 'object' },
    outputSchema: { type: 'object' },
  },
  execute: () => ({ arrived: true }),
}

const installSuite = async (): Promise<CheckResult[]> => {
  const before = checkWindow.webMcpBefore
  const webMcp = installWebMcp()

  describe(`SDK install (${describeSurface(before)})`, () => {
    if (before.modelContext !== undefined) {
      it("leaves the browser's document.modelContext in place", () => {
        expect((document as unknown as WebMcpBefore).modelContext).toBe(before.modelContext)
      })
    }
    if (before.toolManager !== undefined) {
      it("leaves the browser's window.toolManager in place", () => {
        expect((window as unknown as WebMcpBefore).toolManager).toBe(before.toolManager)
      })
    }
    it('delivers a tool registered through window.toolManager to the SDK, which can run it', async () => {
      const controller = new AbortController()
      const toolManager = (window as unknown as { toolManager: ToolManager }).toolManager
      await toolManager.registerTool(probeTool, { signal: controller.signal })
      try {
        const tool = (await webMcp.modelContext.getTools()).find((candidate) => candidate.name === probeTool.name)
        expect(tool).toBeDefined()
        expect(await webMcp.modelContext.executeTool(tool!, {})).toBe('{"arrived":true}')
      } finally {
        controller.abort()
      }
    })
  })
  return runRegistered()
}

const suites: Record<string, () => Promise<CheckResult[]>> = { contract: contractSuite, install: installSuite }
const suite = suites[new URL(location.href).searchParams.get('suite') ?? '']
checkWindow.webMcpChecks = suite ? suite() : Promise.reject(new Error(`unknown suite: ${location.search}`))
