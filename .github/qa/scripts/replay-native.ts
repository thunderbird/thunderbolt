/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The device half of the native replay: runs one checked Maestro flow on a fresh install of the app, records
// it, and reads what the WebView and the backend logged meanwhile. `verify.ts replay --native` decides what counts.

import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import { $ } from 'bun'
import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { keepsProbeLine, measureNative, parseHierarchy } from '../native-layout'
import { platformOf } from './findings'
import { maestroEnv } from './maestro-flow'
import type { FlowRun, RunFlow } from './verify'

/** How long a run waits for the layout probe after its flow, and how many seconds adb gets to say how the emulator is. */
export type RunFlowTiming = { probeWaitMs: number; adbProbeSeconds: number }

/** The probe debounces 250 ms and confirms a problem over 500 ms, as in the gate; adb gets 10 s. */
export const defaultRunFlowTiming: RunFlowTiming = { probeWaitMs: 1200, adbProbeSeconds: 10 }

const nativeSh = join(import.meta.dir, 'native.sh')
const driverTimeout = 'iOS driver not ready in time'
const deviceInfoError = 'XCTest returned HTTP 500 for /deviceInfo'
const androidVideo = '/sdcard/qa-replay.mp4'

/** Neither startup error tells us whether the app passed the flow. */
export const driverDidNotStart = (error?: string) =>
  error === deviceInfoError || error?.includes(driverTimeout) === true

/** The step of a run during which adb lost the emulator. */
type Phase = 'install' | 'flow' | 'tree dump'

/**
 * Thrown by an Android run whose emulator dropped off adb, so the run never counts. With `retry` the emulator is back
 * (or a new one stands in) and the leg can go on; that happens once per leg. A second loss, or a recovery that fails
 * or would end past the leg's deadline, ends the leg. So does any loss when the run has no `recoverBy`.
 */
export class DeviceLost extends Error {
  readonly retry: boolean
  constructor(message: string, retry = false) {
    super(message)
    this.retry = retry
  }
}

/** A line still being written is left out. */
const linesFrom = async (file: string, start: number) => {
  const text = await Bun.file(file).slice(start).text()
  return text
    .slice(0, text.lastIndexOf('\n') + 1)
    .split('\n')
    .slice(0, -1)
}

/**
 * As in the gate: the Android WebView never sees the keyboard, so a field behind it shows only in
 * `maestro hierarchy`, and a control's accessible name comes from the platform's tree. Undefined when the dump failed.
 */
const treeLines = async (deviceId: string, platform: 'ios' | 'android') => {
  const dump = await $`maestro --udid ${deviceId} hierarchy`
    .env({ ...getDefaultEnvironment(), ...maestroEnv() })
    .quiet()
    .nothrow()
  return dump.exitCode === 0 ? measureNative(parseHierarchy(dump.stdout.toString()), platform).problems : undefined
}

/** The leg and the session keep a video apart: the judge and the file job merge every replay leg into one folder. */
export const videoPath = (outDir: string, leg: string | undefined, session: string, run: number) =>
  join(outDir, 'videos', `${leg ? `${leg}-` : ''}${session}-run-${run}.mp4`)

/**
 * Each run uninstalls and reinstalls the app, so no session or draft from an earlier run is left. Android caps a
 * recording at 3 minutes, and its install goes through `native.sh install`, which warms the app up. `layout` gets the
 * tree's lines for the last screen and loses the probe's lines the tree owns (`keepsProbeLine`), as in the gate. An iOS
 * run reads the tree only when `needsTree`, which is the default.
 * An Android install, flow or tree dump that fails while adb says it lost the emulator throws `DeviceLost`. With
 * `recoverBy` the emulator is brought back first. When adb gives no clear answer, the run comes back `inconclusive`.
 */
export const createRunFlow = (opts: {
  platform: 'ios' | 'android'
  deviceId: string
  apps: { onboarding: string; plain: string }
  webviewLog: string
  backendLog: string
  /** The replay leg's name, in each video's name. */
  leg?: string
  /**
   * The epoch ms by which a recovery from a lost emulator must end, so the leg still has time to save its results.
   * Unset, as for fix-native (whose patched and original apps would both need the new emulator), a loss is still
   * detected, but nothing is recovered.
   */
  recoverBy?: number
  /** Tests shorten it. */
  timing?: RunFlowTiming
}): RunFlow => {
  const { platform, webviewLog, backendLog, leg, recoverBy } = opts
  const { probeWaitMs, adbProbeSeconds } = opts.timing ?? defaultRunFlowTiming
  const { appId } = platformOf(platform)
  if (!appId) throw new Error(`platforms.json has no app for ${platform}`)
  const ios = platform === 'ios'
  const device = { id: opts.deviceId, recovered: false }
  /**
   * The `timeout` of each step after a loss, so a hung step is killed by `recoverBy`: the whole seconds before it, less
   * the one a step's hard kill (`timeout -k 1`) may add.
   */
  const left = () => {
    const seconds = Math.floor(((recoverBy ?? 0) - Date.now()) / 1000) - 1
    if (seconds < 1) throw new DeviceLost('emulator dropped off adb, and the leg has no time left to bring it back')
    return seconds
  }
  /**
   * What adb says of the emulator: 'online' when it is ready, 'lost' when adb says it is not found or offline, and
   * 'unclear' for anything else, such as no answer in time or an empty one. The probe gets its time even past
   * `recoverBy`, out of the wrap-up time the leg keeps after it, so a run that ends late still learns whether its
   * failure was the emulator's.
   */
  const probe = async () => {
    const state = await $`timeout -k 1 ${adbProbeSeconds} adb -s ${device.id} get-state`.quiet().nothrow()
    if (state.stdout.toString().trim() === 'device') return 'online'
    return /not found|offline|no such device/.test(`${state.stdout}${state.stderr}`) ? 'lost' : 'unclear'
  }
  /**
   * As the job's boot: `native.sh device`, which keeps our emulator only while adb sees it online with the name
   * qa-android and cold-boots it otherwise, then the warm-up Maestro session the job runs on it. An adb reset ends the
   * WebView stream, so it starts again.
   */
  const recover = async () => {
    device.id = (await $`timeout -k 1 ${left()} ${nativeSh} device android`).text().trim().split('\n').pop() ?? ''
    // The job's last step saves the emulator's log from QA_DEVICE_ID.
    if (Bun.env.GITHUB_ENV) await appendFile(Bun.env.GITHUB_ENV, `QA_DEVICE_ID=${device.id}\n`)
    await $`timeout -k 1 ${left()} ${nativeSh} install android ${device.id} ${resolve(opts.apps.plain)}`
    const warmUp = join(tmpdir(), 'qa-warm-up.yaml')
    await Bun.write(warmUp, `appId: ${appId}\n---\n- launchApp\n`)
    await $`timeout -k 1 ${left()} maestro --udid ${device.id} test ${warmUp}`
      .env({ ...getDefaultEnvironment(), ...maestroEnv() })
      .nothrow()
    // Not quiet: `lost` drops the error, so native.sh's own message is the only reason the job log gets.
    await $`timeout -k 1 ${left()} ${nativeSh} resume-logs ${device.id} ${webviewLog}`
  }
  /**
   * Prints the run and step during which adb lost the emulator. With `recoverBy` it then prints what may explain the
   * loss and, once per leg, gets the emulator back. Always throws.
   */
  const lost = async (phase: Phase, label: string): Promise<never> => {
    console.error(`adb lost the emulator during the ${phase} of ${label}`)
    if (recoverBy === undefined) throw new DeviceLost('emulator dropped off adb')
    const seconds = left()
    await $`timeout -k 1 ${seconds} ${nativeSh} device-lost ${device.id} ${Math.min(adbProbeSeconds, seconds)}`.nothrow()
    if (device.recovered) throw new DeviceLost('emulator dropped off adb a second time in this leg')
    device.recovered = true
    try {
      await recover()
    } catch (error) {
      if (error instanceof DeviceLost) throw error
      throw new DeviceLost('emulator dropped off adb and could not be brought back')
    }
    throw new DeviceLost('emulator dropped off adb', true)
  }
  /**
   * The run never counts. A loss adb states throws (`lost`). Without a clear answer the run is inconclusive and the
   * leg goes on.
   */
  const uncounted = (state: 'lost' | 'unclear', phase: Phase, label: string) =>
    state === 'unclear'
      ? {
          passed: false,
          error: 'adb gave no clear answer about the emulator',
          layout: [],
          logs: [],
          inconclusive: true,
        }
      : lost(phase, label)
  return async (flowYaml, outDir, run, session, signIn, label = session, needsTree = true): Promise<FlowRun> => {
    const deviceId = device.id
    // Absolute, because native.sh moves to the repo root before it reads the path.
    const app = resolve(session.startsWith('c1-first-run-') ? opts.apps.onboarding : opts.apps.plain)
    if (ios) {
      await $`xcrun simctl uninstall ${deviceId} ${appId}`.quiet().nothrow()
      await $`xcrun simctl install ${deviceId} ${app}`.quiet()
    } else {
      try {
        await $`${nativeSh} install android ${deviceId} ${app}`.quiet()
      } catch (error) {
        // adb fails the install at once when it has lost the emulator, and may see it again by the time it is asked.
        const notFound = error instanceof $.ShellError && /device '[^']+' not found/.test(error.stderr.toString())
        const state = notFound ? 'lost' : await probe()
        if (state === 'online') throw error
        return uncounted(state, 'install', label)
      }
    }
    const dir = await mkdtemp(join(tmpdir(), 'qa-flow-'))
    await mkdir(join(outDir, 'videos'), { recursive: true })
    const video = videoPath(outDir, leg, session, run)
    const recorder = Bun.spawn(
      ios
        ? ['xcrun', 'simctl', 'io', deviceId, 'recordVideo', '--codec=h264', '--force', video]
        : ['adb', '-s', deviceId, 'shell', 'screenrecord', '--time-limit', '180', androidVideo],
      { stdout: 'ignore', stderr: 'ignore' },
    )
    const webviewStart = Bun.file(webviewLog).size
    const backendStart = Bun.file(backendLog).size
    const email = `qa-replay-${Date.now()}-${run}@thunderbolt.test`
    const discard = async () => {
      recorder.kill()
      await recorder.exited
      await rm(dir, { recursive: true, force: true })
    }
    const runMaestro = async (file: string) => {
      const proc = Bun.spawn(['maestro', '--udid', deviceId, 'test', '-e', `EMAIL=${email}`, file], {
        env: { ...getDefaultEnvironment(), ...maestroEnv() },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const stdout = new Response(proc.stdout).text()
      let stderr = ''
      for await (const chunk of proc.stderr.pipeThrough(new TextDecoderStream())) {
        stderr += chunk
        // Maestro's main thread died before the first command, but other JVM threads can keep the job alive.
        if (
          ios &&
          stderr.includes('Exception in thread "main" UnknownFailure(') &&
          stderr.includes('/deviceInfo failed, code: 500,') &&
          stderr.includes('at maestro.orchestra.Orchestra.initJsEngine(')
        ) {
          proc.kill('SIGKILL')
          await Promise.all([proc.exited, stdout])
          return { exitCode: 1, output: deviceInfoError }
        }
      }
      return { exitCode: await proc.exited, output: stripVTControlCharacters(`${await stdout}${stderr}`).trim() }
    }
    const maestro = async (name: string, yaml: string) => {
      const file = join(dir, name)
      try {
        await Bun.write(file, yaml)
        return await runMaestro(file)
      } catch (error) {
        await discard()
        throw error
      }
    }
    // A separate test in the same launch, so a failed sign-in is known to be the harness's.
    const signedIn = signIn === undefined ? undefined : await maestro('sign-in.yaml', signIn)
    const signInFailed = signedIn !== undefined && signedIn.exitCode !== 0
    const result = signedIn && signInFailed ? signedIn : await maestro('flow.yaml', flowYaml)
    /** The run never counts: what it recorded is dropped before the emulator is brought back. */
    const drop = async (state: 'lost' | 'unclear', phase: Phase) => {
      await discard()
      return uncounted(state, phase, label)
    }
    const afterFlow = !ios && result.exitCode !== 0 ? await probe() : 'online'
    if (afterFlow !== 'online') return drop(afterFlow, 'flow')
    // The startup message can precede a long stack trace.
    const { output } = result
    const error =
      result.exitCode === 0 ? undefined : output.includes(driverTimeout) ? driverTimeout : output.slice(-1_500)
    await Bun.sleep(probeWaitMs)
    // A run that never counts skips the dump, which would only eat into the leg's time. So does an iOS run whose proof
    // reads no tree line. Android keeps it: a failed dump is one way a lost emulator shows.
    const skipTree = signInFailed || driverDidNotStart(error) || (ios && !needsTree)
    const tree = skipTree ? [] : await treeLines(deviceId, platform)
    // A dump that failed because adb lost the emulator would let even a passed run count with no layout evidence.
    const afterTree = !ios && !tree ? await probe() : 'online'
    if (afterTree !== 'online') return drop(afterTree, 'tree dump')
    if (ios) recorder.kill('SIGINT')
    else await $`adb -s ${deviceId} shell pkill -INT screenrecord`.quiet().nothrow()
    await recorder.exited
    if (!ios) {
      await $`adb -s ${deviceId} pull ${androidVideo} ${video}`.quiet().nothrow()
      await $`adb -s ${deviceId} shell rm -f ${androidVideo}`.quiet().nothrow()
    }
    await rm(dir, { recursive: true, force: true })
    const webview = await linesFrom(webviewLog, webviewStart)
    return {
      signInFailed,
      passed: result.exitCode === 0,
      error,
      video,
      layout: [
        ...webview
          .filter((line) => line.includes('[qa-layout]'))
          .map((line) => line.slice(line.indexOf('[qa-layout]')).trim())
          .filter((line) => keepsProbeLine(line, platform)),
        ...(tree ?? []),
      ],
      logs: [
        ...webview.filter((line) => !line.includes('[qa-layout]')).map((line) => `webview: ${line}`),
        ...(await linesFrom(backendLog, backendStart)).map((line) => `backend: ${line}`),
      ],
    }
  }
}
