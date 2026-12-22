/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import { serveCommands } from '../acp/harness-agent.ts'
import {
  createCommandRouter,
  mustApplyAfterCancellation,
  parseSlashCommand,
  slashCommands,
  slashMenuItems,
} from './commands.ts'
import type { CommandOutcome, ProviderManagerMode, ProviderManagerRunner } from './types.ts'

const managerReturning =
  (expectedMode: ProviderManagerMode, outcome: CommandOutcome, calls: ProviderManagerMode[]): ProviderManagerRunner =>
  async (mode) => {
    calls.push(mode)
    expect(mode).toBe(expectedMode)
    return outcome
  }

const permissionsUnused = async (): Promise<CommandOutcome> => {
  throw new Error('permissions must not open')
}

const compactUnused = async (): Promise<CommandOutcome> => {
  throw new Error('compact must not run')
}

const resumeUnused = async (): Promise<CommandOutcome> => {
  throw new Error('resume must not run')
}

const syncUnused = async (): Promise<CommandOutcome> => {
  throw new Error('sync must not run')
}

const localUnused = {
  permissions: permissionsUnused,
  compact: compactUnused,
  resume: resumeUnused,
  sync: syncUnused,
}

describe('createCommandRouter', () => {
  test('applies deactivation reconciliation after cancellation but skips other outcomes', () => {
    expect(mustApplyAfterCancellation({ kind: 'deactivate', persist: { type: 'clear-active' } })).toBeTrue()
    expect(mustApplyAfterCancellation({ kind: 'exit', deleteLocalData: true })).toBeTrue()
    expect(mustApplyAfterCancellation({ kind: 'exit' })).toBeFalse()
    expect(mustApplyAfterCancellation({ kind: 'handled' })).toBeFalse()
    expect(mustApplyAfterCancellation({ kind: 'forward', text: 'hello' })).toBeFalse()
    expect(
      mustApplyAfterCancellation({
        kind: 'switch',
        selection: { providerId: 'thunderbolt' },
        persist: { type: 'use', providerId: 'thunderbolt' },
        forceReplace: false,
      }),
    ).toBeFalse()
  })

  test('/providers returns the provider manager outcome', async () => {
    const calls: ProviderManagerMode[] = []
    const outcome: CommandOutcome = { kind: 'handled' }
    const router = createCommandRouter(managerReturning('providers', outcome, calls), localUnused)

    expect(await router.handle('/providers')).toBe(outcome)
    expect(calls).toEqual(['providers'])
  })

  test('/models returns the model manager switch outcome unchanged', async () => {
    const calls: ProviderManagerMode[] = []
    const outcome: CommandOutcome = {
      kind: 'switch',
      selection: { providerId: 'thunderbolt', model: 'opus-5' },
      persist: { type: 'select-model', providerId: 'thunderbolt', model: 'opus-5' },
      forceReplace: false,
    }
    const router = createCommandRouter(managerReturning('models', outcome, calls), localUnused)

    expect(await router.handle('/models')).toEqual({
      kind: 'switch',
      selection: { providerId: 'thunderbolt', model: 'opus-5' },
      persist: { type: 'select-model', providerId: 'thunderbolt', model: 'opus-5' },
      forceReplace: false,
    })
    expect(calls).toEqual(['models'])
  })

  test('/login remains handled when login does not change the active selection', async () => {
    const calls: ProviderManagerMode[] = []
    const router = createCommandRouter(
      managerReturning('login', { kind: 'handled' }, calls),
      localUnused,
    )

    expect(await router.handle('/login')).toEqual({ kind: 'handled' })
    expect(calls).toEqual(['login'])
  })

  test('/login returns a changed active selection unchanged', async () => {
    const calls: ProviderManagerMode[] = []
    const outcome: CommandOutcome = {
      kind: 'switch',
      selection: { providerId: 'thunderbolt' },
      persist: { type: 'use', providerId: 'thunderbolt' },
      forceReplace: true,
    }
    const router = createCommandRouter(managerReturning('login', outcome, calls), localUnused)

    expect(await router.handle('/login')).toBe(outcome)
    expect(calls).toEqual(['login'])
  })

  test('/logout returns deactivation after the manager completes remote logout', async () => {
    const calls: ProviderManagerMode[] = []
    const outcome: CommandOutcome = { kind: 'deactivate', persist: { type: 'clear-active' } }
    const router = createCommandRouter(managerReturning('logout', outcome, calls), localUnused)

    expect(await router.handle('/logout')).toEqual({ kind: 'deactivate', persist: { type: 'clear-active' } })
    expect(calls).toEqual(['logout'])
  })

  test('bare exit and quit return exit outcomes', async () => {
    const manager: ProviderManagerRunner = async () => {
      throw new Error('exit must not open the manager')
    }
    const router = createCommandRouter(manager, localUnused)

    expect(await router.handle('exit')).toEqual({ kind: 'exit' })
    expect(await router.handle('quit')).toEqual({ kind: 'exit' })
  })

  test('unknown slash input is forwarded byte-for-byte', async () => {
    const manager: ProviderManagerRunner = async () => {
      throw new Error('unknown input must not open the manager')
    }
    const router = createCommandRouter(manager, localUnused)

    expect(await router.handle('/other text')).toEqual({ kind: 'forward', text: '/other text' })
    expect(await router.handle('/exit')).toEqual({ kind: 'forward', text: '/exit' })
  })

  test('ordinary text is forwarded byte-for-byte', async () => {
    const manager: ProviderManagerRunner = async () => {
      throw new Error('ordinary text must not open the manager')
    }
    const router = createCommandRouter(manager, localUnused)

    expect(await router.handle('  keep spacing  ')).toEqual({ kind: 'forward', text: '  keep spacing  ' })
  })

  test('/permissions returns the permission selector outcome without opening the provider manager', async () => {
    let calls = 0
    const manager: ProviderManagerRunner = async () => {
      throw new Error('permissions must not open the provider manager')
    }
    const router = createCommandRouter(manager, {
      permissions: async () => {
        calls += 1
        return { kind: 'handled' }
      },
      compact: compactUnused,
      resume: resumeUnused,
      sync: syncUnused,
    })

    expect(await router.handle('/permissions')).toEqual({ kind: 'handled' })
    expect(calls).toBe(1)
  })

  test('/compact runs locally with optional trimmed instructions and never opens the provider manager', async () => {
    const manager: ProviderManagerRunner = async () => {
      throw new Error('compact must not open the provider manager')
    }
    const received: (string | undefined)[] = []
    const router = createCommandRouter(manager, {
      permissions: permissionsUnused,
      compact: async (instructions) => {
        received.push(instructions)
        return { kind: 'handled' }
      },
      resume: resumeUnused,
      sync: syncUnused,
    })

    expect(await router.handle('/compact')).toEqual({ kind: 'handled' })
    expect(await router.handle('/compact   keep the API decisions  ')).toEqual({ kind: 'handled' })
    expect(await router.handle('/compact\nfocus on tests')).toEqual({ kind: 'handled' })
    expect(received).toEqual([undefined, 'keep the API decisions', 'focus on tests'])
  })

  test('/resume runs locally with its trimmed argument and never opens the provider manager', async () => {
    const received: (string | undefined)[] = []
    const router = createCommandRouter(async () => {
      throw new Error('resume must not open the provider manager')
    }, {
      ...localUnused,
      resume: async (args) => {
        received.push(args)
        return { kind: 'handled' }
      },
    })

    expect(await router.handle('/resume')).toEqual({ kind: 'handled' })
    expect(await router.handle('/resume  --all ')).toEqual({ kind: 'handled' })
    expect(received).toEqual([undefined, '--all'])
  })

  test('text that only starts with /compact is forwarded to the model', async () => {
    const router = createCommandRouter(async () => {
      throw new Error('must not open the manager')
    }, localUnused)

    expect(await router.handle('/compacted')).toEqual({ kind: 'forward', text: '/compacted' })
    expect(await router.handle('please /compact')).toEqual({ kind: 'forward', text: 'please /compact' })
  })
})

describe('parseSlashCommand', () => {
  const modeAndArgs = (text: string) => {
    const parsed = parseSlashCommand(text)
    return parsed && { mode: parsed.command.mode, args: parsed.args }
  }

  test('accepts arguments only for a command with an argument hint', () => {
    expect(modeAndArgs('/compact')).toEqual({ mode: 'compact', args: undefined })
    expect(modeAndArgs('/compact  ')).toEqual({ mode: 'compact', args: undefined })
    expect(modeAndArgs('/compact summarize the plan')).toEqual({ mode: 'compact', args: 'summarize the plan' })
    expect(modeAndArgs('/models')).toEqual({ mode: 'models', args: undefined })
    expect(modeAndArgs('/models gpt')).toBeNull()
    expect(modeAndArgs('/models ')).toBeNull()
  })

  test('treats leading whitespace, unknown names and longer names as text for the model', () => {
    expect(modeAndArgs('  /compact')).toBeNull()
    expect(modeAndArgs('  /models')).toBeNull()
    expect(modeAndArgs('/compactor')).toBeNull()
    expect(modeAndArgs('/other text')).toBeNull()
    expect(modeAndArgs('hello')).toBeNull()
  })

  test('/resume parses with and without --all, and acp serve does not advertise it', () => {
    expect(modeAndArgs('/resume')).toEqual({ mode: 'resume', args: undefined })
    expect(modeAndArgs('/resume --all')).toEqual({ mode: 'resume', args: '--all' })
    expect(slashCommands.find(({ name }) => name === 'resume')).toMatchObject({ argumentHint: '[--all]' })
    expect(serveCommands.map(({ name }) => name)).not.toContain('resume')
  })

  test('/sync routes locally with its trimmed argument and acp serve does not advertise it', async () => {
    expect(modeAndArgs('/sync on')).toEqual({ mode: 'sync', args: 'on' })
    expect(modeAndArgs('/sync')).toEqual({ mode: 'sync', args: undefined })
    expect(serveCommands.map(({ name }) => name)).not.toContain('sync')

    const received: (string | undefined)[] = []
    const router = createCommandRouter(
      async () => {
        throw new Error('sync must not open the provider manager')
      },
      {
        ...localUnused,
        sync: async (args) => {
          received.push(args)
          return { kind: 'handled' }
        },
      },
    )
    expect(await router.handle('/sync on')).toEqual({ kind: 'handled' })
    expect(await router.handle('/sync  status ')).toEqual({ kind: 'handled' })
    expect(received).toEqual(['on', 'status'])
  })

  test('is offered in autocomplete with an argument hint', () => {
    expect(slashCommands.find(({ name }) => name === 'compact')).toMatchObject({ argumentHint: '[instructions]' })
  })
})

describe('slashMenuItems', () => {
  test('lists the built-ins first, then each skill in order', () => {
    const items = slashMenuItems(
      [
        { name: 'review', description: 'Review code' },
        { name: 'ship', description: 'Ship it' },
      ],
      [],
    )

    expect(items.slice(0, slashCommands.length).map(({ name }) => name)).toEqual(slashCommands.map(({ name }) => name))
    expect(items.slice(slashCommands.length)).toEqual([
      { name: 'review', description: 'Review code' },
      { name: 'ship', description: 'Ship it' },
    ])
  })

  test('collapses a skill description to one line and strips terminal escapes', () => {
    const [item] = slashMenuItems([{ name: 'x', description: 'line one\n\n  line\ttwo\x1b]0;evil\x07 end' }], []).slice(
      -1,
    )

    expect(item?.description).toBe('line one line two end')
  })

  test('keeps a built-in that shadows a skill and labels it, without listing the skill', () => {
    const items = slashMenuItems([{ name: 'sync', description: 'my sync' }], ['sync'])
    const sync = items.filter(({ name }) => name === 'sync')

    expect(sync).toHaveLength(1)
    expect(sync[0]?.description).toContain('skill /sync skipped (built-in wins)')
    expect(sync[0]?.description).not.toContain('my sync')
    expect(items.filter(({ name }) => name !== 'sync')).toHaveLength(slashCommands.length - 1)
  })

  test('does not label an unshadowed built-in', () => {
    const items = slashMenuItems([], [])

    expect(items.every(({ description }) => !description.includes('skipped'))).toBe(true)
  })
})
