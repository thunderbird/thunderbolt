/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Provider-aware bootstrap and direct CLI run loops. */

import { toError } from '@earendil-works/pi-agent-core'
import { resolveSkill } from '../../../shared/agent-core/skills.ts'
import { getSettings, updateSettings } from '../../../shared/sync/dal/settings.ts'
import { printBanner } from '../banner.ts'
import { openLocalDatabase, type LocalDatabase } from '../db/open.ts'
import { createSessionRecorder } from '../db/session-recorder.ts'
import { deleteThunderboltHome } from '../local-data.ts'
import { thunderboltHomeDir } from '../paths.ts'
import { createCommandRouter, mustApplyAfterCancellation } from '../provider-runtime/commands.ts'
import { runProviderManager } from '../provider-runtime/manager.ts'
import { prepareProviderBinding, type ProviderPreparationOptions } from '../provider-runtime/provider-stage.ts'
import { createSettingsLibrary, pickSyncedModel, readSyncedEffort, type SettingsLibrary } from '../settings/library.ts'
import type {
  CommandOutcome,
  HarnessBindingTransaction,
  HarnessRuntime,
  InvocationSelection,
  PreparedPiBinding,
  ProviderManagerIO,
  ProviderRuntime,
} from '../provider-runtime/types.ts'
import { isProviderRuntimeError } from '../provider-runtime/types.ts'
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
  /** Settles once the first skills and settings reads have finished, so input is not accepted before `/name` can resolve. */
  readonly ready: Promise<void>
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
  settings: SettingsLibrary,
): SessionSync => {
  if (!('database' in state)) return { sync: null, stop: recording.stop, ready: Promise.resolve() }
  const sync = dependencies.createSyncSession({ powerSync: state.database.powerSync, write: warn })
  const ready = Promise.all([library.watch(state.database, warn), settings.watch(state.database, warn)]).then(() => {})
  const stop = async (): Promise<void> => {
    library.stop()
    settings.stop()
    try {
      await sync.stop()
    } finally {
      await recording.stop()
    }
  }
  setLiveSession({ stopSync: sync.stop, release: stop, leave })
  void sync.autoStart()
  return { sync, stop, ready }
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

/** How a session follows the account's synced model and reasoning effort, and writes back the user's model pick. */
export type SyncedSettings = {
  /**
   * Switches to the account's selected model and sets its reasoning effort, when they differ from the
   * binding. Must only run while the harness is idle. Resolves to the switch it made, if any.
   */
  readonly apply: (harness: HarnessRuntime, signal?: AbortSignal) => Promise<InvocationSelection | null>
  /** Applies a command the user ran; a `/models` pick on the managed provider is written back to the account. */
  readonly applyUser: (
    outcome: CommandOutcome,
    harness: HarnessRuntime,
    signal?: AbortSignal,
  ) => Promise<InvocationSelection | null>
  /** Saves the model picked in the first-run setup to the account, as a later `/models` pick would. */
  readonly adoptFirstRunPick: (model: string) => Promise<void>
}

/**
 * Builds the session's synced-settings behaviour over its open database. `thinkingPinned` (an explicit
 * `--thinking`) keeps the run's own effort. An explicit `--model` holds until the synced value changes.
 */
export const createSyncedSettings = (options: {
  readonly database: Pick<LocalDatabase, 'db'>
  readonly library: SettingsLibrary
  readonly runtime: ProviderRuntime
  readonly thinkingPinned: boolean
  readonly explicitModel?: string
  readonly warn: (message: string) => void
}): SyncedSettings => {
  const { database, library, runtime, thinkingPinned, warn } = options
  const { defaultModelId, models } = runtime.snapshot().thunderbolt
  // `--model` may be a slug; the account stores row ids.
  let boundModelId =
    options.explicitModel === undefined
      ? defaultModelId
      : (models?.find(({ id, wireModel }) => id === options.explicitModel || wireModel === options.explicitModel)?.id ??
        options.explicitModel)
  // The account value this session has dealt with: an explicit `--model` holds against the current one, and a
  // value acts once, when it changes. It also follows the account whenever the account agrees with the binding.
  let handled = options.explicitModel !== undefined ? library.current().selectedModel : null
  // The last synced value whose switch failed and was reported; it keeps retrying without repeating itself.
  let failureReported: string | null = null
  library.subscribe((next) => {
    if (next.selectedModel === boundModelId) handled = next.selectedModel
    if (next.selectedModel !== failureReported) failureReported = null
  })

  const applyEffort = async (harness: HarnessRuntime): Promise<void> => {
    if (thinkingPinned || harness.currentProviderId() !== 'thunderbolt') return
    try {
      const effort = await readSyncedEffort(database, boundModelId, harness.reasoning.capabilities())
      if (effort !== undefined && effort !== harness.reasoning.current()) await harness.reasoning.set(effort)
    } catch (error) {
      warn(`Warning: could not apply your reasoning effort (${toError(error).message}).\n`)
    }
  }

  const switchToSynced = async (
    harness: HarnessRuntime,
    id: string,
    signal?: AbortSignal,
  ): Promise<InvocationSelection | null> => {
    try {
      const selection = await applyCommandOutcome(
        {
          kind: 'switch',
          selection: { providerId: 'thunderbolt', model: id },
          persist: { type: 'select-model', providerId: 'thunderbolt', model: id },
          forceReplace: false,
        },
        runtime,
        harness,
        { signal },
      )
      boundModelId = id
      handled = id
      return selection
    } catch (error) {
      const failure = toError(error)
      // An app BYOK or custom model, or a confidential one under a token: not ours to apply.
      if (isProviderRuntimeError(failure, 'model-not-found') || isProviderRuntimeError(failure, 'WEB_LOGIN_REQUIRED')) {
        handled = id
        return null
      }
      throw failure
    }
  }

  /** Saves the pick to the account; resolves to the account value it superseded. */
  const writeBack = async (id: string): Promise<string | null> => {
    try {
      const { selected_model } = await getSettings(database.db, { selected_model: String }, { camelCase: false })
      if (selected_model !== id) await updateSettings(database.db, { selected_model: id })
      return selected_model ?? null
    } catch (error) {
      warn(`Warning: could not save your model choice to your account (${toError(error).message}).\n`)
      return library.current().selectedModel
    }
  }

  return {
    apply: async (harness, signal) => {
      const id = pickSyncedModel(library.current(), harness.currentProviderId(), boundModelId, handled)
      let selection: InvocationSelection | null = null
      let failure: Error | null = null
      if (id !== null) {
        try {
          selection = await switchToSynced(harness, id, signal)
        } catch (error) {
          failure = toError(error)
        }
      }
      await applyEffort(harness)
      if (id === null || failure === null || signal?.aborted || failureReported === id) return selection
      failureReported = id
      throw failure
    },
    applyUser: async (outcome, harness, signal) => {
      const selection = await applyCommandOutcome(outcome, runtime, harness, { signal })
      if (outcome.kind !== 'switch' || selection?.providerId !== 'thunderbolt') return selection
      boundModelId = selection.model ?? runtime.snapshot().thunderbolt.defaultModelId
      // A /models pick, or a model chosen while logging in, supersedes the account's value until it changes.
      if (outcome.persist.type === 'select-model' || (outcome.persist.type === 'use' && outcome.persist.model)) {
        handled = await writeBack(boundModelId)
      }
      await applyEffort(harness)
      return selection
    },
    adoptFirstRunPick: async (model) => {
      boundModelId = model
      handled = await writeBack(model)
    },
  }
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

/** The synced-settings behaviour for a session, or null when there is no database to follow. */
export const syncedSettingsFor = (
  state: DatabaseState,
  library: SettingsLibrary,
  runtime: ProviderRuntime,
  config: CommandSyntaxRunConfig,
  warn: (message: string) => void,
): SyncedSettings | null =>
  'database' in state
    ? createSyncedSettings({
        database: state.database,
        library,
        runtime,
        thinkingPinned: config.thinking !== undefined,
        explicitModel: config.selection.model,
        warn,
      })
    : null

/** Writes the managed model chosen in first-run setup to the account; a `--model` flag or a skipped setup writes nothing. */
const adoptFirstRunPick = async (
  synced: SyncedSettings | null,
  config: CommandSyntaxRunConfig,
  bootstrapped: CommandSyntaxRunConfig,
): Promise<void> => {
  const { providerId, model } = bootstrapped.selection
  if (bootstrapped === config || providerId !== 'thunderbolt' || model === undefined) return
  await synced?.adoptFirstRunPick(model)
}

/** Applies the account's synced settings before a plain-REPL line; a failure is reported and never drops the line. */
export const applySyncedQuietly = async (
  synced: SyncedSettings | null,
  harness: HarnessRuntime,
  terminal: TerminalIO,
  runtime: ProviderRuntime,
  signal: AbortSignal,
): Promise<void> => {
  try {
    const selection = await synced?.apply(harness, signal)
    if (selection?.model === undefined) return
    const label = runtime.snapshot().thunderbolt.models?.find(({ id }) => id === selection.model)?.label
    terminal.write(`Switched to ${sanitizeTerminalText(label ?? selection.model)} (from your account).\n`)
  } catch (error) {
    if (!signal.aborted) terminal.write(interactiveError(toError(error)))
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
  synced: SyncedSettings | null,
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
        await applySyncedQuietly(synced, harness, terminal, runtime, signal)
        const outcome = await router.handle(line)
        if (signal.aborted && !mustApplyAfterCancellation(outcome)) return false
        if (outcome.kind === 'exit') return outcome.deleteLocalData === true
        await (synced ? synced.applyUser(outcome, harness, signal) : applyCommandOutcome(outcome, runtime, harness, { signal }))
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
  const settings = createSettingsLibrary()
  let synced: SyncedSettings | null = null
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
          settings,
        )
        stopRecording = session.stop
        await session.ready
        synced = syncedSettingsFor(database, settings, runtime, bootstrapped.config, warn)
        await adoptFirstRunPick(synced, config, bootstrapped.config)
        return {
          harness: connectedHarness,
          model: bootstrapped.binding.wireModel,
          resume: recording.resume,
          sync: session.sync ?? undefined,
          skills: library,
          settings,
        }
      },
      initialPermissionMode: config.yolo ? 'yolo' : 'ask',
      fullscreen: config.fullscreen,
      thinking: config.thinking,
      applyOutcome: (outcome, connectedHarness, signal) =>
        synced
          ? synced.applyUser(outcome, connectedHarness, signal)
          : applyCommandOutcome(outcome, runtime, connectedHarness, { signal }),
      applySynced: async (connectedHarness, signal) => (await synced?.apply(connectedHarness, signal)) ?? null,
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
    const settings = createSettingsLibrary()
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
      settings,
    )
    stopRecording = session.stop
    await session.ready
    dependencies.printBanner()
    const synced = syncedSettingsFor(database, settings, runtime, bootstrapped.config, warn)
    await adoptFirstRunPick(synced, config, bootstrapped.config)
    deleteLocalData = await runPlainRepl(
      harness,
      runtime,
      terminal,
      managerIO,
      permissionState,
      dependencies.runProviderManager,
      recording.resume,
      session.sync,
      synced,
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
