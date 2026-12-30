/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import path from 'node:path'
import { memoize } from '@/lib/memoize'
import { bundleSandboxScript } from './bundle-sandbox-script'
import type { SandboxLimits } from './constants'
import type { SandboxJob, SandboxResult, SandboxRuntime } from './sandbox'
import { loadSpreadsheetEngines } from './spreadsheet-engines'
import { installWorkbooks } from './workbook-bridge'

/** A file that sits next to a package's entry point. The packages' `exports` maps hide these files. */
const besideEntry = (specifier: string, filename: string) =>
  path.join(path.dirname(Bun.resolveSync(specifier, import.meta.dir)), filename)

const compileFile = async (file: string) => WebAssembly.compile(await Bun.file(file).arrayBuffer())

const readPackageFile = async (specifier: string) =>
  new Uint8Array(await Bun.file(Bun.resolveSync(specifier, import.meta.dir)).arrayBuffer())

// Share the files, but start each script with fresh workbook engines.
const excelizeWasm = memoize(async () => Bun.gunzipSync(await readPackageFile('excelize-wasm/excelize.wasm.gz')))
const ironcalcWasm = memoize(() => readPackageFile('@ironcalc/wasm/wasm_bg.wasm'))

const loadWorkbooks: SandboxRuntime['loadWorkbooks'] = async () => {
  const engines = await loadSpreadsheetEngines(await excelizeWasm(), await ironcalcWasm())
  return (vm, limits, stop) => installWorkbooks(vm, engines, limits, stop)
}

/**
 * Test only: the same files `office-script.worker.ts` fetches in the app (see the aliases in
 * `vite.config.ts`), read from `node_modules` so Bun can run the real VM and the real libraries.
 */
export const loadTestSandboxRuntime = memoize(
  async (): Promise<SandboxRuntime> => ({
    wasm: await compileFile(Bun.resolveSync('quickjs-wasi/quickjs.wasm', import.meta.dir)),
    extensions: [
      { name: 'encoding', wasm: await compileFile(Bun.resolveSync('quickjs-wasi/encoding.so', import.meta.dir)) },
    ],
    libraries: [
      await Bun.file(besideEntry('docx', 'index.umd.cjs')).text(),
      await Bun.file(besideEntry('pptxgenjs', 'pptxgen.bundle.js')).text(),
    ],
    ooxmlLibrary: await bundleSandboxScript(path.join(import.meta.dir, 'ooxml-globals.ts')),
    checkScript: await bundleSandboxScript(path.join(import.meta.dir, 'check-package.ts')),
    loadWorkbooks,
  }),
)

export type TestRunner = (job: SandboxJob, limits: SandboxLimits) => Promise<SandboxResult>

/** Run one job at a time in a worker without Symbol.dispose, as on older WebKit. */
export const createNoDisposeWorker = () => {
  const worker = new Worker(new URL('./no-symbol-dispose.test-worker.ts', import.meta.url))
  let queue: Promise<unknown> = new Promise<void>((resolve) => {
    worker.onmessage = () => resolve()
  })
  const run: TestRunner = (job, limits) => {
    const result = queue.then(
      () =>
        new Promise<SandboxResult>((resolve) => {
          worker.onmessage = ({ data }: MessageEvent<SandboxResult>) => resolve(data)
          worker.postMessage({ job, limits })
        }),
    )
    queue = result
    return result
  }
  return { run, terminate: () => worker.terminate() }
}
