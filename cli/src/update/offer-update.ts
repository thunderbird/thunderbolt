/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** The two user-facing update flows: the prompt after a 426, and `thunderbolt update`. */

import { toError } from '@earendil-works/pi-agent-core'
import { createTerminalIOFromStreams } from '../ui/prompt.ts'
import type { TerminalIO } from '../ui/prompt.ts'
import { canSelfUpdate, checkForUpdate, installCommand, installUpdate, restartCli, updateCli } from './self-update.ts'
import type { AvailableUpdate, UpdateCheck, UpdateOptions, UpdateResult } from './self-update.ts'
import type { AppVersionUnsupportedError } from './version-gate.ts'
import { updateCommand } from './version-gate.ts'
import { hasSessionProgress } from './session-progress.ts'

export type OfferUpdateDependencies = {
  /** Whether a person can answer: stdin and stderr, where the prompt goes, are both terminals. */
  readonly interactive: boolean
  /** Whether this install is a release binary that can replace itself. */
  readonly canSelfUpdate: boolean
  /**
   * Whether re-running the original command is safe: false once the session has run a tool or
   * completed a turn, which a restart would repeat or lose.
   */
  readonly canRestart: boolean
  readonly readLine: (prompt: string) => Promise<string | null>
  readonly write: (text: string) => void
  /** Finds the release to offer, without downloading it. */
  readonly check: (minVersion: string | null) => Promise<UpdateCheck>
  /** Installs the offered release and returns the new binary's path. */
  readonly install: (update: AvailableUpdate) => Promise<string>
  readonly restart: (executablePath: string) => Promise<number>
}

/** Resolves to the operation's value, or to its failure as an `Error`, so a caller can branch flat. */
const settle = async <Value>(operation: () => Promise<Value>): Promise<Value | Error> => {
  try {
    return await operation()
  } catch (error) {
    return toError(error)
  }
}

/** Whether a Y/n answer accepts; an empty answer takes the default, yes. */
const accepts = (answer: string): boolean => ['', 'y', 'yes'].includes(answer.trim().toLowerCase())

/**
 * Explains a version rejection and, at a terminal on a release binary, offers to update in place
 * and restart with the same arguments.
 *
 * @returns the exit code for this process: the restarted CLI's, or 1 when nothing was restarted
 */
export const offerUpdate = async (
  rejection: AppVersionUnsupportedError,
  dependencies: OfferUpdateDependencies,
): Promise<number> => {
  if (!dependencies.interactive || !dependencies.canSelfUpdate) {
    dependencies.write(
      dependencies.canSelfUpdate
        ? `thunderbolt: ${rejection.message}\n`
        : `thunderbolt: ${rejection.headline}\nUpdate with: ${installCommand}\n`,
    )
    return 1
  }

  dependencies.write(`thunderbolt: ${rejection.headline}\n`)
  const update = await settle(() => dependencies.check(rejection.minAppVersion))
  if (update instanceof Error) {
    dependencies.write(`Could not check for updates: ${update.message}\nUpdate with: ${installCommand}\n`)
    return 1
  }
  // Only offer an update that would satisfy the server; otherwise neither path can help.
  if (update.kind === 'none-meets-minimum') {
    dependencies.write(
      `No released Thunderbolt CLI meets v${update.minVersion} yet (the newest is v${update.latest}). Contact your server administrator.\n`,
    )
    return 1
  }
  if (update.kind === 'up-to-date') {
    dependencies.write(`v${update.version} is already the newest release. Contact your server administrator.\n`)
    return 1
  }

  const version = update.release.version
  const answer = await dependencies.readLine(
    dependencies.canRestart
      ? `Update available: upgrade to v${version} and restart? [Y/n] `
      : `Update available: upgrade to v${version}? [Y/n] `,
  )
  if (answer === null || !accepts(answer)) {
    dependencies.write(`Run \`${updateCommand}\` when you are ready.\n`)
    return 1
  }

  dependencies.write('Updating…\n')
  const path = await settle(() => dependencies.install(update))
  if (path instanceof Error) {
    dependencies.write(`Update failed: ${path.message}\nUpdate with: ${installCommand}\n`)
    return 1
  }
  if (!dependencies.canRestart) {
    dependencies.write(
      `Updated to v${version}. This session had already done work, so it was not restarted; run your command again.\n`,
    )
    return 1
  }
  dependencies.write(`Updated to v${version}. Restarting…\n\n`)
  try {
    return await dependencies.restart(path)
  } catch (error) {
    // The new binary is already in place, so reinstalling would not help.
    dependencies.write(
      `Updated to v${version}, but could not restart: ${toError(error).message}\nRun your command again.\n`,
    )
    return 1
  }
}

/**
 * Runs `thunderbolt update`: replaces this release binary with the newest release.
 *
 * @returns the process exit code
 */
export const runUpdateCommand = async (
  write: (text: string) => void,
  update: (options: UpdateOptions) => Promise<UpdateResult> = updateCli,
): Promise<number> => {
  try {
    const result = await update({})
    write(
      result.kind === 'up-to-date'
        ? `thunderbolt v${result.version} is already the latest release.\n`
        : `Updated thunderbolt v${result.from} → v${result.to} (${result.path}).\n`,
    )
    return 0
  } catch (error) {
    write(`thunderbolt update: ${toError(error).message}\n`)
    return 1
  }
}

/** The process this flow runs in, injectable so the terminal wiring can be tested. */
export type TerminalUpdateEnvironment = {
  /** Whether a person can answer: stdin is a terminal and so is stderr, where the prompt is written. */
  readonly isInteractive: () => boolean
  readonly openTerminal: () => Pick<TerminalIO, 'readLine' | 'close'>
  readonly write: (text: string) => void
  readonly canSelfUpdate: () => boolean
  readonly hasSessionProgress: () => boolean
  readonly check: OfferUpdateDependencies['check']
  readonly install: OfferUpdateDependencies['install']
  readonly restart: (executablePath: string, argv: readonly string[]) => Promise<number>
}

const processEnvironment: TerminalUpdateEnvironment = {
  isInteractive: () => Boolean(process.stdin.isTTY) && Boolean(process.stderr.isTTY),
  openTerminal: () => createTerminalIOFromStreams(process.stdin, process.stderr),
  write: (text) => process.stderr.write(text),
  canSelfUpdate,
  hasSessionProgress,
  check: (minVersion) => checkForUpdate({ minVersion }),
  install: (update) => installUpdate(update),
  restart: restartCli,
}

/**
 * Builds the production prompt flow over this process's terminal, re-running it with `argv`. The
 * terminal is opened only when a question is asked, so a piped stdin (`acp serve`) is never read.
 */
export const createOfferUpdate =
  (argv: readonly string[], environment: TerminalUpdateEnvironment = processEnvironment) =>
  async (rejection: AppVersionUnsupportedError): Promise<number> => {
    let terminal: Pick<TerminalIO, 'readLine' | 'close'> | undefined
    const closeTerminal = (): void => {
      terminal?.close()
      terminal = undefined
    }
    try {
      return await offerUpdate(rejection, {
        interactive: environment.isInteractive(),
        canSelfUpdate: environment.canSelfUpdate(),
        canRestart: !environment.hasSessionProgress(),
        readLine: (prompt) => {
          terminal ??= environment.openTerminal()
          return terminal.readLine(prompt)
        },
        write: environment.write,
        check: environment.check,
        install: environment.install,
        restart: (executablePath) => {
          // Release the terminal before the new process takes it over.
          closeTerminal()
          return environment.restart(executablePath, argv)
        },
      })
    } finally {
      closeTerminal()
    }
  }
