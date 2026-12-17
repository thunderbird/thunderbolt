/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, mock } from 'bun:test'
import { i18n } from '@/i18n'
import type { Theme } from '@/lib/theme-provider'
import { buildCommands, type BuildCommandsDeps } from './use-commands'
import type { PaletteCommand } from './types'

const makeDeps = (overrides: Partial<BuildCommandsDeps> = {}): BuildCommandsDeps => ({
  i18n,
  flags: { voice: false, tasks: false, dev: false },
  minimalMode: false,
  isAnonymous: false,
  personalAgentsAllowed: true,
  personalModelsAllowed: true,
  showDownloadApp: false,
  isMac: true,
  showShortcuts: true,
  onNewChat: () => {},
  onSetTheme: () => {},
  onToggleSidebar: () => {},
  onSignOut: () => {},
  onClearAllChats: () => {},
  ...overrides,
})

const byId = (commands: PaletteCommand[], id: string) => commands.find((command) => command.id === id)

const runOf = (command: PaletteCommand | undefined) => {
  if (!command || !('run' in command)) {
    throw new Error('expected an action command with a run handler')
  }
  return command.run
}

describe('buildCommands — navigation gating', () => {
  it('hides voice/tasks/dev nav commands when their flags are off', () => {
    const ids = buildCommands(makeDeps()).map((command) => command.id)
    expect(ids).not.toContain('voice')
    expect(ids).not.toContain('tasks')
    expect(ids).not.toContain('dev-settings')
    expect(ids).not.toContain('message-simulator')
    // Ungated core routes are always present.
    expect(ids).toContain('agents')
    expect(ids).toContain('preferences')
  })

  it('reveals each gated nav command only when its own flag is on', () => {
    const voiceOnly = buildCommands(makeDeps({ flags: { voice: true, tasks: false, dev: false } })).map((c) => c.id)
    expect(voiceOnly).toContain('voice')
    expect(voiceOnly).not.toContain('tasks')
    expect(voiceOnly).not.toContain('dev-settings')

    const tasksOnly = buildCommands(makeDeps({ flags: { voice: false, tasks: true, dev: false } })).map((c) => c.id)
    expect(tasksOnly).toContain('tasks')
    expect(tasksOnly).not.toContain('voice')

    const devOnly = buildCommands(makeDeps({ flags: { voice: false, tasks: false, dev: true } })).map((c) => c.id)
    expect(devOnly).toContain('dev-settings')
    expect(devOnly).toContain('message-simulator')
    expect(devOnly).not.toContain('voice')
  })
})

describe('buildCommands, minimal mode', () => {
  const allFlags = { voice: true, tasks: true, dev: true }

  it('offers the Settings destinations and create commands by default', () => {
    const ids = buildCommands(makeDeps({ flags: allFlags })).map((command) => command.id)
    expect(ids).toEqual(expect.arrayContaining(['agents', 'models', 'preferences', 'dev-settings', 'create-model']))
  })

  it('drops every /settings/* navigation and the create commands that open them', () => {
    const commands = buildCommands(makeDeps({ flags: allFlags, minimalMode: true }))

    const settingsRoutes = commands.filter((command) => 'to' in command && command.to.startsWith('/settings/'))
    expect(settingsRoutes).toEqual([])
    expect(commands.filter((command) => command.section === 'create').map((command) => command.id)).toEqual([
      'new-chat',
    ])
  })

  it('keeps the routes and actions that are not Settings pages', () => {
    const ids = buildCommands(makeDeps({ flags: allFlags, minimalMode: true })).map((command) => command.id)
    expect(ids).toEqual(
      expect.arrayContaining(['tasks', 'message-simulator', 'new-chat', 'clear-all-chats', 'toggle-sidebar']),
    )
  })
})

describe('buildCommands, personal agents', () => {
  it('offers Create Agent only while members may add agents', () => {
    const ids = (personalAgentsAllowed: boolean) =>
      buildCommands(makeDeps({ personalAgentsAllowed })).map((command) => command.id)
    expect(ids(true)).toEqual(expect.arrayContaining(['create-agent', 'create-model', 'create-skill']))
    expect(ids(false)).not.toContain('create-agent')
    expect(ids(false)).toEqual(expect.arrayContaining(['create-model', 'create-skill']))
  })
})

describe('buildCommands, theme commands', () => {
  const themeIds = (overrides: Partial<BuildCommandsDeps>) =>
    buildCommands(makeDeps(overrides))
      .map((command) => command.id)
      .filter((id) => id.startsWith('theme-'))

  it('offers Set Light, Set Dark and Use System outside minimal mode', () => {
    expect(themeIds({ minimalMode: false })).toEqual(['theme-light', 'theme-dark', 'theme-system'])
  })

  it('drops them in minimal mode', () => {
    expect(themeIds({ minimalMode: true })).toEqual([])
  })
})

describe('buildCommands, shortcut hints', () => {
  const sidebarShortcut = (overrides: Partial<BuildCommandsDeps>) =>
    byId(buildCommands(makeDeps(overrides)), 'toggle-sidebar')?.shortcut

  it('shows the platform shortcut when showShortcuts is on', () => {
    expect(sidebarShortcut({ showShortcuts: true, isMac: true })).toBe('⌘B')
    expect(sidebarShortcut({ showShortcuts: true, isMac: false })).toBe('Ctrl+B')
  })

  it('omits the shortcut when showShortcuts is off', () => {
    expect(sidebarShortcut({ showShortcuts: false })).toBeUndefined()
  })
})

describe('buildCommands, sign out', () => {
  it('offers Sign out and Clear all chats by default', () => {
    const ids = buildCommands(makeDeps({ minimalMode: false })).map((command) => command.id)
    expect(ids).toContain('sign-out')
    expect(ids).toContain('clear-all-chats')
  })

  it('drops Sign out for an anonymous session but keeps Clear all chats', () => {
    const ids = buildCommands(makeDeps({ isAnonymous: true })).map((command) => command.id)
    expect(ids).not.toContain('sign-out')
    expect(ids).toContain('clear-all-chats')
  })

  it('keeps Sign out in minimal mode for a real account', () => {
    const ids = buildCommands(makeDeps({ minimalMode: true, isAnonymous: false })).map((command) => command.id)
    expect(ids).toContain('sign-out')
  })
})

describe('buildCommands — action wiring', () => {
  it('routes sign-out and clear-all-chats to the injected callbacks', () => {
    const onSignOut = mock(() => {})
    const onClearAllChats = mock(() => {})
    const commands = buildCommands(makeDeps({ onSignOut, onClearAllChats }))

    runOf(byId(commands, 'sign-out'))()
    runOf(byId(commands, 'clear-all-chats'))()

    expect(onSignOut).toHaveBeenCalledTimes(1)
    expect(onClearAllChats).toHaveBeenCalledTimes(1)
  })

  it('routes new chat and each theme command to the injected handlers', () => {
    const onNewChat = mock(() => {})
    const onSetTheme = mock((_theme: Theme) => {})
    const commands = buildCommands(makeDeps({ onNewChat, onSetTheme }))

    runOf(byId(commands, 'new-chat'))()
    expect(onNewChat).toHaveBeenCalledTimes(1)

    runOf(byId(commands, 'theme-light'))()
    runOf(byId(commands, 'theme-dark'))()
    runOf(byId(commands, 'theme-system'))()
    expect(onSetTheme.mock.calls).toEqual([['light'], ['dark'], ['system']])
  })

  it('includes the download command only behind its gate', () => {
    expect(byId(buildCommands(makeDeps({ showDownloadApp: false })), 'download-app')).toBeUndefined()
    expect(byId(buildCommands(makeDeps({ showDownloadApp: true })), 'download-app')).toBeDefined()
  })

  it('shows a platform-aware toggle-sidebar shortcut hint', () => {
    expect(byId(buildCommands(makeDeps({ isMac: true })), 'toggle-sidebar')?.shortcut).toBe('⌘B')
    expect(byId(buildCommands(makeDeps({ isMac: false })), 'toggle-sidebar')?.shortcut).toBe('Ctrl+B')
  })
})

describe('buildCommands, personal models', () => {
  it('offers Create Model only while members may add models', () => {
    const ids = (personalModelsAllowed: boolean) =>
      buildCommands(makeDeps({ personalModelsAllowed })).map((command) => command.id)
    expect(ids(true)).toContain('create-model')
    expect(ids(false)).not.toContain('create-model')
    expect(ids(false)).toEqual(expect.arrayContaining(['create-agent', 'create-skill']))
  })
})
