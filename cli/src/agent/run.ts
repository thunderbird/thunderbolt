/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Provider-aware bootstrap and direct CLI run loops. */

import { toError } from '@earendil-works/pi-agent-core'
import { resolveSkill } from '../../../shared/agent-core/skills.ts'
import { printBanner } from '../banner.ts'
import { openLocalDatabase, type LocalDatabase } from '../db/open.ts'
import { createSessionRecorder } from '../db/session-recorder.ts'
import { deleteThunderboltHome } from '../local-data.ts'
import { thunderboltHomeDir } from '../paths.ts'
import { createCommandRouter, mustApplyAfterCancellation } from '../provider-runtime/commands.ts'
import { runProviderManager } from '../provider-runtime/manager.ts'
import { prepareProviderBinding, type ProviderPreparationOptions } from '../provider-runtime/provider-stage.ts'
import type {
  CommandOutcome,
  HarnessBindingTransaction,
  HarnessRuntime,
  InvocationSelection,
  PreparedPiBinding,
  ProviderManagerIO,
  ProviderRuntime,
} from '../provider-runtime/types.ts'
import { attachRenderer, formatCompactionOutcome } from '../ui/render.ts'
import { sanitizeTerminalText } from './terminal-text.ts'
import { createPlainProviderManagerIO } from '../ui/provider-manager.ts'
import { createTerminalIO } from '../ui/prompt.ts'
import { runSyncCommand, type SyncHandle } from '../sync/enrol.ts'
import { revokedMessage, setLiveSession } from '../sync/revocation.ts'
import { createSyncSession, type SyncSession } from '../sync/session.ts'
import { createSkillLibrary, type SkillLibrary } from '../skills/library.ts'
import { createResumeHandler, type ResumeHandler } from '../ui/resume-picker.ts'
import type { TerminalIO } from '../ui/prompt.ts'
import { runTuiRepl } from '../ui/tui.ts'
import { trackSessionProgress } from '../update/session-progress.ts'
import { appVersionRejection, findAppVersionRejection } from '../update/version-gate.ts'
import { createHarnessRuntime } from './harness.ts'
import { attachPermissionGate, choosePermissionMode, type PermissionMode } from './permissions.ts'
import type { CommandSyntaxRunConfig, HarnessConfig } from './types.ts'

type TerminalEnvironment = {
  readonly interactive: boolean
  readonly stdoutIsTty: boolean
  readonly noTuiEnv: boolean
}
type PermissionModeState = { mode: PermissionMode }
type HarnessBootstrapContext = {
  readonly interactive: boolean
  readonly signal?: AbortSignal
}

export type RunAgentDependencies = {
  readonly createTerminalIO: () => TerminalIO
  readonly createHarnessRuntime: typeof createHarnessRuntime
  readonly openLocalDatabase: typeof openLocalDatabase
  readonly createSyncSession: typeof createSyncSession
  readonly runTuiRepl: typeof runTuiRepl
  readonly runProviderManager: typeof runProviderManager
  readonly attachRenderer: typeof attachRenderer
  readonly attachPermissionGate: typeof attachPermissionGate
  readonly printBanner: typeof printBanner
  readonly setExitCode: (code: number) => void
  /** Removes the whole Thunderbolt home directory. */
  readonly removeLocalData: () => Promise<string>
  readonly writeOut: (text: string) => void
  readonly terminalEnvironment: () => TerminalEnvironment
}

/** The history database for an interactive session: open, or the reason it could not be. */
export type DatabaseState = { readonly database: LocalDatabase } | { readonly error: Error }

/** Opens the history database; a failure is reported once through `warn` and kept in the result. */
const openDatabase = async (
  dependencies: RunAgentDependencies,
  warn: (message: string) => void,
): Promise<DatabaseState> => {
  try {
    return { database: await dependencies.openLocalDatabase({ home: thunderboltHomeDir(), report: warn }) }
  } catch (error) {
    const failure = toError(error)
    warn(
      `Warning: could not open the local history database, so this session will not be saved (${failure.message}).\n`,
    )
    return { error: failure }
  }
}

/** Records the session into an open database, and builds the `/resume` handler over it. Stopping closes the database. */
const startRecording = (
  state: DatabaseState,
  harness: HarnessRuntime,
  cwd: string,
  warn: (message: string) => void,
): { readonly resume: ResumeHandler; readonly stop: () => Promise<void> } => {
  if (!('database' in state)) {
    return { resume: createResumeHandler({ target: state, harness, cwd }), stop: async () => {} }
  }
  const recorder = createSessionRecorder({ db: state.database.db, harness, cwd, warn })
  const close = async (): Promise<void> => {
    try {
      await recorder.close()
    } finally {
      await state.database.close()
    }
  }
  let closing: Promise<void> | undefined
  return {
    resume: createResumeHandler({ target: { db: state.database.db, recorder }, harness, cwd }),
    stop: () => (closing ??= close()),
  }
}

/** Gives an interactive run the account's live skills: the `skill` tool, the listing and `/name` expansion. */
const withSkills = <T extends object>(
  config: T,
  library: SkillLibrary,
): T & Pick<HarnessConfig, 'skills' | 'resolveSkillToken'> => ({
  ...config,
  skills: () => library.current().skills,
  resolveSkillToken: (slug) => {
    const { skills, shadowed } = library.current()
    return shadowed.includes(slug) ? null : resolveSkill(skills, slug)
  },
})

/** The sync wiring of an interactive session: the engine handle and the teardown that stops it before the database closes. */
type SessionSync = {
  readonly sync: SyncSession | null
  readonly stop: () => Promise<void>
  /** Settles once the first skills read has finished, so input is not accepted before `/name` can resolve. */
  readonly skillsReady: Promise<void>
}

/**
 * Creates the session's sync over its open database, lends it to the revoked-device reset and starts it when
 * `sync.json` says it is on. Without a database there is nothing to sync.
 */
const startSync = (
  state: DatabaseState,
  recording: { readonly stop: () => Promise<void> },
  dependencies: RunAgentDependencies,
  warn: (message: string) => void,
  leave: () => void,
  library: SkillLibrary,
): SessionSync => {
  if (!('database' in state)) return { sync: null, stop: recording.stop, skillsReady: Promise.resolve() }
  const sync = dependencies.createSyncSession({ powerSync: state.database.powerSync, write: warn })
  const skillsReady = library.watch(state.database, warn)
  const stop = async (): Promise<void> => {
    library.stop()
    try {
      await sync.stop()
    } finally {
      await recording.stop()
    }
  }
  setLiveSession({ stopSync: sync.stop, release: stop, leave })
  void sync.autoStart()
  return { sync, stop, skillsReady }
}

/** Decides whether an interactive REPL should use the rich TUI. */
export const shouldUseTui = (config: CommandSyntaxRunConfig, env: { isTty: boolean; noTuiEnv: boolean }): boolean =>
  config.mode === 'repl' && !config.noTui && env.isTty && !env.noTuiEnv

/** Persists a first-run switch after preparing it, disposing on persistence failure. */
const commitBootstrapSwitch = async (
  config: CommandSyntaxRunConfig,
  outcome: Extract<CommandOutcome, { kind: 'switch' }>,
  runtime: ProviderRuntime,
  context: HarnessBootstrapContext,
): Promise<{ readonly config: CommandSyntaxRunConfig; readonly binding: PreparedPiBinding }> => {
  const prepared = await prepareProviderBinding(runtime, outcome.selection, { signal: context.signal })
  try {
    await runtime.manage(outcome.persist)
  } catch (error) {
    await prepared.dispose()
    throw error
  }
  return { config: { ...config, selection: outcome.selection }, binding: prepared }
}

/**
 * Resolves the initial binding before a harness exists. An active migrated
 * profile is prepared directly so its repair guidance surfaces without
 * reopening onboarding.
 */
export const bootstrapBeforeHarness = async (
  config: CommandSyntaxRunConfig,
  runtime: ProviderRuntime,
  io: ProviderManagerIO,
  terminal: HarnessBootstrapContext,
  manager: typeof runProviderManager = runProviderManager,
): Promise<{ readonly config: CommandSyntaxRunConfig; readonly binding: PreparedPiBinding }> => {
  const hasExplicitProvider = config.selection.providerId !== undefined
  const needsFirstRun = runtime.snapshot().activeProviderId === null && !hasExplicitProvider
  if (!needsFirstRun) {
    return { config, binding: await prepareProviderBinding(runtime, config.selection, { signal: terminal.signal }) }
  }

  if (!terminal.interactive) {
    throw new Error('Run thunderbolt in a terminal to choose a provider before starting inference.')
  }
  // The profile chosen below doesn't exist yet, so the flag would have nothing to
  // override; the setup asks for an OpenAI-compatible model's window instead.
  if (config.selection.contextWindow !== undefined) {
    throw new Error('--context-window needs a provider profile. Run thunderbolt without it to set one up first.')
  }

  const outcome = await manager(io, runtime, 'first-run', terminal.signal)
  if (outcome.kind === 'switch') return commitBootstrapSwitch(config, outcome, runtime, terminal)
  throw new Error('Provider setup was cancelled before a provider was selected.')
}

/** Applies one routed command while keeping HarnessRuntime the live transaction owner. */
export const applyCommandOutcome = async (
  outcome: CommandOutcome,
  runtime: ProviderRuntime,
  harness: HarnessRuntime,
  preparation: ProviderPreparationOptions = {},
): Promise<InvocationSelection | null> => {
  if (outcome.kind === 'switch') {
    const prepared = await prepareProviderBinding(runtime, outcome.selection, preparation)
    let persistenceRevision: number | null = null
    const transaction: HarnessBindingTransaction = {
      commit: async () => {
        const committed = await runtime.manage({ type: 'commit-persistence', command: outcome.persist })
        persistenceRevision = committed.revision
      },
      rollback: async () => {
        if (persistenceRevision === null) throw new Error('Provider persistence was not committed.')
        await runtime.manage({ type: 'rollback-persistence', revision: persistenceRevision })
      },
      finalize: async () => {
        if (persistenceRevision === null) throw new Error('Provider persistence was not committed.')
        await runtime.manage({ type: 'finalize-persistence', revision: persistenceRevision })
      },
    }
    await harness.switchBinding(prepared, transaction, { forceReplace: outcome.forceReplace })
    return outcome.selection
  }

  if (outcome.kind === 'deactivate') {
    const onPersistFailure = outcome.persist?.type === 'remove-byok' ? 'restore-binding' : 'remain-deactivated'
    try {
      await harness.deactivate(
        async () => {
          if (outcome.persist !== null) await runtime.manage(outcome.persist)
        },
        { onPersistFailure },
      )
    } catch (error) {
      if (outcome.failure !== undefined) {
        throw new AggregateError([outcome.failure, error], outcome.failure.message)
      }
      throw error
    }
    if (outcome.failure !== undefined) throw outcome.failure
    return null
  }

  if (outcome.kind === 'forward') await harness.prompt(outcome.text)
  return null
}

/** Surfaces a backend version rejection that ended a turn without throwing (the SDK resolves it). */
const throwIfAppVersionRejected = (): void => {
  const rejection = appVersionRejection()
  if (rejection) throw rejection
}

/** Formats an interactive error without retaining a failed prompt for replay. */
const interactiveError = (error: Error): string => `Error: ${sanitizeTerminalText(error.message)}\n`

/** Aborts a harness once with its caller signal and exposes cleanup settlement. */
const abortOnSignal = (harness: HarnessRuntime, signal: AbortSignal) => {
  let abort: Promise<void> | undefined
  const abortHarness = (): void => {
    abort ??= harness.abort()
  }
  signal.addEventListener('abort', abortHarness, { once: true })
  if (signal.aborted) abortHarness()
  return {
    settle: async () => {
      signal.removeEventListener('abort', abortHarness)
      await abort
    },
  }
}

/** Runs one prompt with a cancellation listener scoped to that one-shot turn. */
const promptOneShot = async (
  harness: HarnessRuntime,
  prompt: string,
  signal: AbortSignal,
): Promise<Awaited<ReturnType<HarnessRuntime['prompt']>> | null> => {
  const cancellation = abortOnSignal(harness, signal)

  try {
    if (signal.aborted) return null
    const result = await harness.prompt(prompt)
    if (!signal.aborted) return result
    return null
  } finally {
    await cancellation.settle()
  }
}

/** Drives the plain readline command router until EOF or an explicit exit; true when the exit asks to delete local data. */
const runPlainRepl = async (
  harness: HarnessRuntime,
  runtime: ProviderRuntime,
  terminal: TerminalIO,
  managerIO: ProviderManagerIO,
  permissionState: PermissionModeState,
  manager: typeof runProviderManager,
  resume: ResumeHandler,
  sync: SyncHandle | null,
): Promise<boolean> => {
  const { signal } = terminal
  const router = createCommandRouter((mode) => manager(managerIO, runtime, mode, signal, harness.currentProviderId), {
    permissions: async () => {
      permissionState.mode = await choosePermissionMode(managerIO, permissionState.mode)
      return { kind: 'handled' }
    },
    compact: async (instructions) => {
      // A clean cancel resolves null, so a rejection is a real failure even
      // when it raced Ctrl+C, and the loop's catch drops errors once cancelled.
      try {
        terminal.write(`${await formatCompactionOutcome(harness.compact(instructions))}\n`)
      } catch (error) {
        terminal.write(interactiveError(toError(error)))
      }
      return { kind: 'handled' }
    },
    resume: (args) => resume(args, managerIO),
    sync: (args) => runSyncCommand(args, managerIO, signal, undefined, sync ?? undefined),
  })
  const cancellation = abortOnSignal(harness, signal)
  try {
    while (true) {
      const line = await terminal.readLine('› ')
      if (line === null) return false
      if (line.trim() === '') continue

      try {
        const outcome = await router.handle(line)
        if (signal.aborted && !mustApplyAfterCancellation(outcome)) return false
        if (outcome.kind === 'exit') return outcome.deleteLocalData === true
        await applyCommandOutcome(outcome, runtime, harness, { signal })
        throwIfAppVersionRejected()
      } catch (error) {
        if (signal.aborted) return false
        // Leave the REPL so the entrypoint can offer the update.
        if (findAppVersionRejection(error)) throw error
        terminal.write(interactiveError(toError(error)))
      }
    }
  } finally {
    await cancellation.settle()
  }
}

/** Removes the Thunderbolt home once the database is closed, then says so. */
const deleteLocalDataAndReport = async (dependencies: RunAgentDependencies): Promise<void> => {
  dependencies.writeOut(`${await dependencies.removeLocalData()}\n`)
}

/** Runs the TUI session and disposes any harness created during connection. */
const runTuiSession = async (
  config: CommandSyntaxRunConfig,
  runtime: ProviderRuntime,
  dependencies: RunAgentDependencies,
): Promise<void> => {
  let harness: HarnessRuntime | null = null
  let stopRecording: () => Promise<void> = async () => {}
  const createdHarness = (): HarnessRuntime | null => harness
  const library = createSkillLibrary()
  let deleteLocalData = false
  let revoked = false
  try {
    await dependencies.runTuiRepl(runtime, {
      onDeleteLocalData: () => {
        deleteLocalData = true
      },
      connect: async (io, signal, requestExit) => {
        const bootstrapped = await bootstrapBeforeHarness(
          config,
          runtime,
          io,
          { interactive: true, signal },
          dependencies.runProviderManager,
        )
        const connectedHarness = await dependencies.createHarnessRuntime(
          withSkills(bootstrapped.config, library),
          bootstrapped.binding,
        )
        trackSessionProgress(connectedHarness)
        harness = connectedHarness
        const warn = (message: string) => io.write(message)
        const database = await openDatabase(dependencies, warn)
        const recording = startRecording(database, connectedHarness, config.cwd, warn)
        const session = startSync(
          database,
          recording,
          dependencies,
          warn,
          () => {
            revoked = true
            requestExit()
          },
          library,
        )
        stopRecording = session.stop
        await session.skillsReady
        return {
          harness: connectedHarness,
          model: bootstrapped.binding.wireModel,
          resume: recording.resume,
          sync: session.sync ?? undefined,
          skills: library,
        }
      },
      initialPermissionMode: config.yolo ? 'yolo' : 'ask',
      fullscreen: config.fullscreen,
      thinking: config.thinking,
      applyOutcome: (outcome, connectedHarness, signal) =>
        applyCommandOutcome(outcome, runtime, connectedHarness, { signal }),
    })
  } finally {
    setLiveSession(null)
    try {
      await stopRecording()
    } finally {
      await createdHarness()?.dispose()
    }
  }
  if (revoked) dependencies.writeOut(`${revokedMessage}\n`)
  if (deleteLocalData) await deleteLocalDataAndReport(dependencies)
}

/** Runs the plain session with one terminal owned and closed by this path. */
const runPlainSession = async (
  config: CommandSyntaxRunConfig,
  runtime: ProviderRuntime,
  dependencies: RunAgentDependencies,
  environment: TerminalEnvironment,
): Promise<void> => {
  const terminal = dependencies.createTerminalIO()
  let harness: HarnessRuntime | null = null
  let stopRecording: () => Promise<void> = async () => {}
  let deleteLocalData = false
  let revoked = false
  try {
    const managerIO = createPlainProviderManagerIO(terminal)
    const bootstrapped = await bootstrapBeforeHarness(
      config,
      runtime,
      managerIO,
      { interactive: environment.interactive, signal: terminal.signal },
      dependencies.runProviderManager,
    )

    const library = createSkillLibrary()
    const harnessConfig =
      bootstrapped.config.mode === 'oneshot' ? bootstrapped.config : withSkills(bootstrapped.config, library)
    harness = await dependencies.createHarnessRuntime(harnessConfig, bootstrapped.binding)
    trackSessionProgress(harness)
    const permissionState: PermissionModeState = {
      mode: bootstrapped.config.yolo ? 'yolo' : 'ask',
    }

    dependencies.attachRenderer(harness, () => runtime.snapshot().thunderbolt.status)
    dependencies.attachPermissionGate(harness, { getMode: () => permissionState.mode, ask: terminal.ask })
    if (bootstrapped.config.mode === 'oneshot') {
      const result = await promptOneShot(harness, bootstrapped.config.prompt, terminal.signal)
      if (result === null) {
        dependencies.setExitCode(130)
        return
      }
      if (result.stopReason === 'error') {
        throwIfAppVersionRejected()
        dependencies.setExitCode(1)
      }
      terminal.write('\n')
      return
    }

    const database = await openDatabase(dependencies, (message) => terminal.write(message))
    const warn = (message: string) => terminal.write(message)
    const recording = startRecording(database, harness, bootstrapped.config.cwd, warn)
    const session = startSync(
      database,
      recording,
      dependencies,
      warn,
      () => {
        revoked = true
        terminal.close()
      },
      library,
    )
    stopRecording = session.stop
    await session.skillsReady
    dependencies.printBanner()
    deleteLocalData = await runPlainRepl(
      harness,
      runtime,
      terminal,
      managerIO,
      permissionState,
      dependencies.runProviderManager,
      recording.resume,
      session.sync,
    )
  } finally {
    setLiveSession(null)
    try {
      await stopRecording()
    } finally {
      try {
        if (harness) await harness.dispose()
      } finally {
        terminal.close()
      }
    }
  }
  if (revoked) dependencies.writeOut(`${revokedMessage}\n`)
  if (deleteLocalData) await deleteLocalDataAndReport(dependencies)
}

/** Builds a run function around injectable terminal/harness seams for ordering tests. */
export const createRunAgent =
  (dependencies: RunAgentDependencies) =>
  async (config: CommandSyntaxRunConfig, runtime: ProviderRuntime): Promise<void> => {
    const environment = dependencies.terminalEnvironment()
    const useTui =
      environment.interactive &&
      shouldUseTui(config, {
        isTty: environment.stdoutIsTty,
        noTuiEnv: environment.noTuiEnv,
      })
    return useTui
      ? runTuiSession(config, runtime, dependencies)
      : runPlainSession(config, runtime, dependencies, environment)
  }

const defaultDependencies: RunAgentDependencies = {
  createTerminalIO,
  createHarnessRuntime,
  openLocalDatabase,
  createSyncSession,
  runTuiRepl,
  runProviderManager,
  attachRenderer,
  attachPermissionGate,
  printBanner,
  setExitCode: (code) => {
    process.exitCode = code
  },
  removeLocalData: () => deleteThunderboltHome(),
  writeOut: (text) => {
    process.stdout.write(text)
  },
  terminalEnvironment: () => ({
    interactive: Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY),
    stdoutIsTty: Boolean(process.stdout.isTTY),
    noTuiEnv: Boolean(process.env.THUNDERBOLT_NO_TUI),
  }),
}

/** Runs one direct CLI invocation against the injected provider runtime. */
export const runAgent = createRunAgent(defaultDependencies)
