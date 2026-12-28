/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

it('includes the CLI package in a release version bump', () => {
  const result = Bun.spawnSync({
    cmd: ['bun', 'run', 'scripts/create-release.ts', '--version', '9.8.7', '--dry-run'],
    cwd: join(import.meta.dir, '..'),
    stdout: 'pipe',
    stderr: 'pipe',
  })

  expect(result.exitCode).toBe(0)
  expect(result.stdout.toString()).toContain('  - cli/package.json')
})

describe('create-release.ts input validation', () => {
  const scriptPath = join(import.meta.dir, 'create-release.ts')

  /** Runs the real script in dry-run mode, so nothing is written even if validation lets an input through. */
  const runDryRun = (...args: string[]) => {
    const result = Bun.spawnSync(['bun', scriptPath, '--dry-run', ...args], { stdout: 'pipe', stderr: 'pipe' })
    return { exitCode: result.exitCode, stderr: result.stderr.toString() }
  }

  it.each([['1.2.3; touch /tmp/pwned'], ['1.2.3$(id)'], ['1.2'], ['1.2.3-rc']])('rejects version %p', (version) => {
    const { exitCode, stderr } = runDryRun('--version', version)

    expect(exitCode).toBe(1)
    expect(stderr).toContain('Invalid version')
  })

  it('rejects an unknown platform', () => {
    const { exitCode, stderr } = runDryRun('--version', '1.2.3', '--platform', 'all;id')

    expect(exitCode).toBe(1)
    expect(stderr).toContain('Invalid platform')
  })

  it('accepts a valid version and platform', () => {
    expect(runDryRun('--version', 'v1.2.3', '--platform', 'desktop').exitCode).toBe(0)
  })
})

describe('create-release.ts repository refs', () => {
  // Stands in for cargo, which would reject the fixture's one-line Cargo.toml
  const cargoStub = mkdtempSync(join(tmpdir(), 'create-release-cargo-'))
  writeFileSync(join(cargoStub, 'cargo'), '#!/bin/sh\necho "$*" > Cargo.lock\nexit "${FAKE_CARGO_EXIT:-0}"\n', {
    mode: 0o755,
  })
  afterAll(() => rmSync(cargoStub, { recursive: true, force: true }))

  // Keeps the developer's git config (signing, hooks, default branch) out of the fixture repos
  const gitEnv = {
    ...process.env,
    PATH: `${cargoStub}:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Release Test',
    GIT_AUTHOR_EMAIL: 'release-test@example.com',
    GIT_COMMITTER_NAME: 'Release Test',
    GIT_COMMITTER_EMAIL: 'release-test@example.com',
  }
  const fixtureFiles = {
    'package.json': '{ "version": "1.0.0" }\n',
    'cli/package.json': '{ "version": "1.0.0" }\n',
    'src-tauri/Cargo.toml': 'version = "1.0.0"\n',
    'src-tauri/Cargo.lock': '',
    'src-tauri/tauri.conf.json': '{ "version": "1.0.0" }\n',
    'src-tauri/gen/android/app/tauri.properties': 'tauri.android.versionName=1.0.0\n',
    'scripts/create-release.ts': readFileSync(join(import.meta.dir, 'create-release.ts'), 'utf8'),
  }
  const tempDirs: string[] = []

  afterEach(() => {
    tempDirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }))
  })

  // With precomposeUnicode off, macOS Git keeps decomposed Unicode names as written, so fixtures get the refs they ask for
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(['git', '-c', 'core.precomposeUnicode=false', ...args], {
      cwd,
      env: gitEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.toString())
    }
    return result.stdout.toString().trim()
  }

  /** Creates a repo running a copy of the real script, with `tag` on the first commit and a `feat` commit after it. */
  const createRepo = (tag?: string, initArgs: string[] = []) => {
    const dir = mkdtempSync(join(tmpdir(), 'create-release-'))
    tempDirs.push(dir)
    const repo = join(dir, 'repo')
    for (const [path, content] of Object.entries(fixtureFiles)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true })
      writeFileSync(join(repo, path), content)
    }
    git(repo, 'init', '-q', '-b', 'main', ...initArgs)
    git(repo, 'add', '.')
    // "!" means major, so a range that reached back past the tag would detect 2.0.0
    git(repo, 'commit', '-q', '-m', 'feat!: initial')
    if (tag) {
      // `git tag` refuses names starting with "-", but such a tag can still be pushed, fetched and described
      git(repo, 'update-ref', `refs/tags/${tag}`, 'HEAD')
    }
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'feat: after the tag')
    return repo
  }

  const runScript = (repo: string, ...args: string[]) => {
    const result = Bun.spawnSync(['bun', 'scripts/create-release.ts', ...args], {
      cwd: repo,
      env: gitEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
  }

  /** Files left by a payload: `pwned` from a shell, `pwned..HEAD` from an injected `git log --output`. */
  const payloadFiles = (repo: string) => readdirSync(repo).filter((name) => name.startsWith('pwned'))

  it.each([
    ['v1.0.0'],
    ['v1.0.0;touch${IFS}pwned;#'],
    ['v1.0.0$(touch${IFS}pwned)'],
    ['--output=pwned'],
    ['HEAD'],
    ['@'],
    ['refs/heads/main'],
    ['v1.0.0\u00a0'],
    ['\ufeffv1.0.0'],
  ])('auto-detects from the commits after tag %p without running it', (tag) => {
    const repo = createRepo(tag)

    const { exitCode, stdout } = runScript(repo, '--type', 'auto', '--dry-run')

    expect(payloadFiles(repo)).toEqual([])
    expect(exitCode).toBe(0)
    expect(stdout).toContain('Auto-detected version: 1.1.0 (type: minor)')
  })

  it('auto-detects from the commits after an annotated tag, and a dry run edits and commits nothing', () => {
    const repo = createRepo()
    git(repo, 'tag', '-a', 'v1.0.0', '-m', 'v1.0.0', 'HEAD~1')

    const { exitCode, stdout } = runScript(repo, '--type', 'auto', '--dry-run')

    expect(exitCode).toBe(0)
    expect(stdout).toContain('Auto-detected version: 1.1.0 (type: minor)')
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('feat: after the tag')
    expect(git(repo, 'status', '--porcelain')).toBe('')
  })

  it('bumps the patch for --type patch', () => {
    expect(runScript(createRepo(), '--type', 'patch', '--dry-run').stdout).toContain(
      'Auto-detected version: 1.0.1 (type: patch)',
    )
  })

  it('reads the whole history when the repo has no tag', () => {
    const { exitCode, stdout } = runScript(createRepo(), '--dry-run')

    expect(exitCode).toBe(0)
    expect(stdout).toContain('Auto-detected version: 2.0.0 (type: major)')
  })

  const branches = [
    'release;touch${IFS}pwned;#',
    "rel';touch${IFS}pwned;'",
    'rel`touch${IFS}pwned`',
    "rel\u202e';touch${IFS}pwned;'",
    '--mirror',
    '+main',
    'main\u00a0',
  ]
  const pushModes = ['--push', 'pasted commands'] as const

  /** Puts the repo on `branch` with an origin whose main is one commit ahead, so a force push of main would show. */
  const checkoutWithRemote = (repo: string, branch: string) => {
    const remote = join(dirname(repo), 'remote.git')
    git(dirname(repo), 'init', '-q', '--bare', remote)
    git(repo, 'remote', 'add', 'origin', remote)
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'fix: only on remote main')
    git(repo, 'push', '-q', 'origin', 'main')
    git(repo, 'reset', '-q', '--hard', 'HEAD~1')
    // symbolic-ref, because `git checkout -b` refuses names starting with "-"
    git(repo, 'update-ref', `refs/heads/${branch}`, 'HEAD')
    git(repo, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`)
    return remote
  }

  const expectBranchAndTagPushed = (repo: string, remote: string, branch: string) => {
    expect(payloadFiles(repo)).toEqual([])
    expect(git(repo, 'status', '--porcelain')).toBe('')
    expect(git(remote, 'for-each-ref', '--format=%(refname) %(subject)').split('\n').sort()).toEqual(
      [
        'refs/heads/main fix: only on remote main',
        `refs/heads/${branch} chore: bump version to 1.2.3 for desktop release`,
        'refs/tags/v1.2.3-desktop-rc chore: bump version to 1.2.3 for desktop release',
      ].sort(),
    )
    expect(git(remote, 'rev-parse', `refs/heads/${branch}`)).toBe(git(repo, 'rev-parse', `refs/heads/${branch}`))
    expect(git(repo, 'grep', '-l', '-F', '1.2.3', 'HEAD', '--', '.', ':!scripts').split('\n')).toEqual(
      [
        'cli/package.json',
        'package.json',
        'src-tauri/Cargo.toml',
        'src-tauri/gen/android/app/tauri.properties',
        'src-tauri/tauri.conf.json',
      ].map((path) => `HEAD:${path}`),
    )
  }

  /** Releases desktop 1.2.3, pushing with --push or by running each push command the script prints through sh. */
  const releaseAndPush = (repo: string, mode: (typeof pushModes)[number]) => {
    if (mode === '--push') {
      expect(runScript(repo, '--version', '1.2.3', '--platform', 'desktop', '--push').exitCode).toBe(0)
      return
    }
    const { exitCode, stdout } = runScript(repo, '--version', '1.2.3', '--platform', 'desktop')
    const pushCommands = stdout.split('\n').filter((line) => line.startsWith('   git '))

    expect(exitCode).toBe(0)
    expect(pushCommands.map((line) => Bun.spawnSync(['sh', '-c', line], { cwd: repo, env: gitEnv }).exitCode)).toEqual([
      0, 0,
    ])
  }

  it.each(branches.flatMap((branch) => pushModes.map((mode) => [branch, mode] as const)))(
    'pushes branch %p and its tag without touching remote main (%s)',
    (branch, mode) => {
      const repo = createRepo('v1.0.0')
      const remote = checkoutWithRemote(repo, branch)

      releaseAndPush(repo, mode)

      expectBranchAndTagPushed(repo, remote, branch)
    },
  )

  it.each(pushModes)('pushes main past a tag named HEAD (%s)', (mode) => {
    const repo = createRepo('HEAD')
    const remote = join(dirname(repo), 'remote.git')
    git(dirname(repo), 'init', '-q', '--bare', remote)
    git(repo, 'remote', 'add', 'origin', remote)
    git(repo, 'push', '-q', 'origin', 'main')

    releaseAndPush(repo, mode)

    const head = git(repo, 'rev-parse', 'refs/heads/main')
    expect(payloadFiles(repo)).toEqual([])
    expect(git(remote, 'for-each-ref', '--format=%(refname) %(objectname)').split('\n')).toEqual([
      `refs/heads/main ${head}`,
      `refs/tags/v1.2.3-desktop-rc ${head}`,
    ])
  })

  it('prints the branch refspec in single quotes with each apostrophe escaped', () => {
    const repo = createRepo('v1.0.0')
    checkoutWithRemote(repo, "it's")

    const { stdout } = runScript(repo, '--version', '1.2.3', '--platform', 'desktop')

    expect(stdout).toContain(
      `\n   git -c core.precomposeUnicode=false push origin 'refs/heads/it'\\''s:refs/heads/it'\\''s'\n`,
    )
  })

  /** Everything a release run can change: the work tree, HEAD, local tags and the remote's refs. */
  const repoState = (repo: string, remote: string) =>
    [
      git(repo, 'status', '--porcelain'),
      git(repo, 'rev-parse', 'HEAD'),
      git(repo, 'tag', '-l'),
      git(remote, 'for-each-ref'),
    ].join('\n')

  const releaseArgs = (push: boolean) => ['--version', '1.2.3', '--platform', 'desktop', ...(push ? ['--push'] : [])]

  it.each([[false], [true]])('stops before changing anything when HEAD is detached (--push: %p)', (push) => {
    const repo = createRepo('v1.0.0')
    const remote = checkoutWithRemote(repo, 'main')
    git(repo, 'checkout', '-q', '--detach')
    const before = repoState(repo, remote)

    const { exitCode, stderr } = runScript(repo, ...releaseArgs(push))

    expect(exitCode).toBe(1)
    expect(stderr).toContain('HEAD is not on a branch')
    expect(repoState(repo, remote)).toBe(before)
  })

  /** Stores an annotated tag made at `target` under `ref`, then deletes the ref git tag first gave it. */
  const storeAnnotatedTagAs = (repo: string, name: string, target: string, ref: string) => {
    git(repo, 'tag', '-a', name, '-m', name, target)
    git(repo, 'update-ref', ref, `refs/tags/${name}`)
    git(repo, 'update-ref', '-d', `refs/tags/${name}`)
  }

  // git describe would print the name inside each of these tags, which is not the ref that holds it
  it.each([
    ['renamed', (repo: string) => storeAnnotatedTagAs(repo, 'inner', 'HEAD~1', 'refs/tags/v1.0.0')],
    [
      'copied under a second ref',
      (repo: string) => {
        git(repo, 'tag', '-a', 'v1.0.0', '-m', 'v1.0.0', 'HEAD~1')
        git(repo, 'update-ref', 'refs/tags/v1.0.0-copy', 'refs/tags/v1.0.0')
      },
    ],
    [
      'named like a different tag',
      (repo: string) => {
        storeAnnotatedTagAs(repo, 'v1.0.0', 'HEAD', 'refs/tags/other')
        git(repo, 'tag', 'v1.0.0', 'HEAD~1')
      },
    ],
  ])('refuses to auto-detect past an annotated tag %s, before changing anything', (_, storeTags) => {
    const repo = createRepo()
    const remote = checkoutWithRemote(repo, 'release')
    storeTags(repo)
    const before = repoState(repo, remote)

    const { exitCode, stderr } = runScript(repo, '--type', 'auto', '--platform', 'desktop')

    expect(exitCode).toBe(1)
    expect(stderr).toContain('holds an annotated tag named')
    expect(repoState(repo, remote)).toBe(before)
  })

  it('ignores a renamed annotated tag that HEAD cannot reach', () => {
    const repo = createRepo('v1.0.0')
    storeAnnotatedTagAs(
      repo,
      'inner',
      git(repo, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'side'),
      'refs/tags/v9.0.0',
    )

    const { exitCode, stdout } = runScript(repo, '--type', 'auto', '--dry-run')

    expect(exitCode).toBe(0)
    expect(stdout).toContain('Auto-detected version: 1.1.0 (type: minor)')
  })

  it.each([
    ['a UTF-8', [], Buffer.from('feat: caf\u00e9\n', 'utf8')],
    ['an ISO-8859-1', ['-c', 'i18n.commitEncoding=ISO-8859-1'], Buffer.from('feat: caf\u00e9\n', 'latin1')],
    ['an undeclared non-UTF-8', [], Buffer.from('feat: caf\u00e9\n', 'latin1')],
  ])('reads %s commit subject when git log is set to print ISO-8859-1', (_, commitArgs, message) => {
    const repo = createRepo()
    git(repo, 'tag', 'v1.0.0')
    git(repo, 'config', 'i18n.logOutputEncoding', 'ISO-8859-1')
    const messageFile = join(dirname(repo), 'message')
    writeFileSync(messageFile, message)
    git(repo, ...commitArgs, 'commit', '-q', '--allow-empty', '-F', messageFile)

    const { exitCode, stdout } = runScript(repo, '--type', 'auto', '--dry-run')

    expect(exitCode).toBe(0)
    expect(stdout).toContain('Auto-detected version: 1.1.0 (type: minor)')
  })

  /** Packs `count` lightweight tags onto HEAD~1 with one packed-refs write, since creating them one by one is slow. */
  const packManyTags = (repo: string, count: number) => {
    const target = git(repo, 'rev-parse', 'HEAD~1')
    const lines = Array.from(
      { length: count },
      (_, i) => `${target} refs/tags/v0.0.0-load.${String(i).padStart(200, '0')}\n`,
    )
    writeFileSync(join(repo, '.git', 'packed-refs'), `# pack-refs with: peeled fully-peeled sorted \n${lines.join('')}`)
  }

  it('auto-detects past more tags than a 1 MiB output buffer holds', () => {
    const repo = createRepo()
    packManyTags(repo, 5_000)
    const tagList = git(
      repo,
      'for-each-ref',
      '--merged=HEAD',
      '--format=%(refname)%00%(objecttype)%00%(tag)',
      'refs/tags',
    )

    const { exitCode, stdout } = runScript(repo, '--type', 'auto', '--dry-run')

    expect(tagList.length).toBeGreaterThan(1024 * 1024)
    expect(exitCode).toBe(0)
    expect(stdout).toContain('Auto-detected version: 1.1.0 (type: minor)')
  })

  it('stops before changing anything when the tag list outgrows its buffer', () => {
    const repo = createRepo()
    packManyTags(repo, 5_000)
    // The real 64 MiB bound needs about a million tags, so this copy of the script lowers it to 1 MiB
    const script = fixtureFiles['scripts/create-release.ts']
    const lowered = script.replace('const tagListMaxBuffer = 64 * 1024 * 1024', 'const tagListMaxBuffer = 1024 * 1024')
    writeFileSync(join(repo, 'scripts/create-release.ts'), lowered)
    git(repo, 'commit', '-qam', 'chore: lower the tag list bound')
    const remote = checkoutWithRemote(repo, 'release')
    const before = repoState(repo, remote)

    const { exitCode, stderr } = runScript(repo, '--type', 'auto', '--platform', 'desktop')

    expect(lowered).not.toBe(script)
    expect(exitCode).toBe(1)
    expect(stderr).toContain('ENOBUFS')
    expect(repoState(repo, remote)).toBe(before)
  })

  it('reads the whole history when git log is set to print ISO-8859-1 and the repo has no tag', () => {
    const repo = createRepo()
    git(repo, 'config', 'i18n.logOutputEncoding', 'ISO-8859-1')
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'fix: caf\u00e9')

    const { exitCode, stdout } = runScript(repo, '--type', 'auto', '--dry-run')

    expect(exitCode).toBe(0)
    expect(stdout).toContain('Auto-detected version: 2.0.0 (type: major)')
  })

  /** Runs `command` in sh with `$ff` set to a raw 0xFF byte, because a JS string argument always reaches git as UTF-8. */
  const shWithRawByte = (repo: string, command: string) => {
    const result = Bun.spawnSync(['sh', '-c', `ff=$(printf '\\377'); ${command}`], {
      cwd: repo,
      env: gitEnv,
      stderr: 'pipe',
    })
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.toString())
    }
  }

  /** Only the reftable backend can store a ref name that is not valid UTF-8 on every file system. */
  const createReftableRepo = () => createRepo(undefined, ['--ref-format=reftable'])

  /** `git init --ref-format=reftable` needs Git 2.45, which CI has; an older local Git skips these cases. */
  const canInitReftable = () => {
    const dir = mkdtempSync(join(tmpdir(), 'create-release-reftable-'))
    tempDirs.push(dir)
    return (
      Bun.spawnSync(['git', 'init', '-q', '--ref-format=reftable', dir], { env: gitEnv, stderr: 'pipe' }).exitCode === 0
    )
  }

  const hasReftable = canInitReftable()

  it('has the Git reftable support that CI requires', () => {
    expect({ ci: Boolean(process.env.CI), hasReftable }).not.toEqual({ ci: true, hasReftable: false })
  })

  describe.skipIf(!hasReftable)('on the reftable backend', () => {
    it.each([[false], [true]])(
      'stops before changing anything when the branch name is not valid UTF-8 (--push: %p)',
      (push) => {
        const repo = createReftableRepo()
        const remote = checkoutWithRemote(repo, 'main')
        // Decoding the 0xFF byte as U+FFFD would name this other branch, on an older commit
        git(repo, 'branch', 'rel\ufffd', 'HEAD~1')
        shWithRawByte(repo, 'git update-ref "refs/heads/rel$ff" HEAD && git symbolic-ref HEAD "refs/heads/rel$ff"')
        const before = repoState(repo, remote)

        const { exitCode, stdout, stderr } = runScript(repo, ...releaseArgs(push))

        expect(exitCode).toBe(1)
        expect(stderr).toContain('not valid for encoding utf-8')
        expect(stdout).not.toContain('push origin')
        expect(repoState(repo, remote)).toBe(before)
      },
    )

    it('stops before changing anything when an annotated tag is stored under a ref that is not valid UTF-8', () => {
      const repo = createReftableRepo()
      const remote = checkoutWithRemote(repo, 'release')
      git(repo, 'tag', '-a', 'inner', '-m', 'inner', 'HEAD~1')
      shWithRawByte(repo, 'git update-ref "refs/tags/v1.0.0$ff" refs/tags/inner && git update-ref -d refs/tags/inner')
      const before = repoState(repo, remote)

      const { exitCode, stderr } = runScript(repo, '--type', 'auto', '--platform', 'desktop')

      expect(exitCode).toBe(1)
      expect(stderr).toContain('not valid for encoding utf-8')
      expect(repoState(repo, remote)).toBe(before)
    })

    it('stops when the nearest tag name is not valid UTF-8', () => {
      const repo = createReftableRepo()
      shWithRawByte(repo, 'git update-ref "refs/tags/v1.0.0$ff" HEAD~1')
      // Decoding the 0xFF byte as U+FFFD would name this tag, on a commit after HEAD, so no commits would be read
      git(
        repo,
        'update-ref',
        'refs/tags/v1.0.0\ufffd',
        git(repo, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'side'),
      )

      const { exitCode, stdout, stderr } = runScript(repo, '--type', 'auto', '--dry-run')

      expect(exitCode).toBe(1)
      expect(stderr).toContain('not valid for encoding utf-8')
      expect(stdout).not.toContain('Auto-detected version')
    })

    it.each(pushModes)('pushes a reftable branch whose name holds a literal U+FFFD (%s)', (mode) => {
      const repo = createReftableRepo()
      const remote = checkoutWithRemote(repo, 'rel\ufffd')

      releaseAndPush(repo, mode)

      expectBranchAndTagPushed(repo, remote, 'rel\ufffd')
    })

    it('auto-detects from a reftable tag whose name holds a literal U+FFFD', () => {
      const repo = createReftableRepo()
      git(repo, 'update-ref', 'refs/tags/v1.0.0\ufffd', 'HEAD~1')

      const { exitCode, stdout } = runScript(repo, '--type', 'auto', '--dry-run')

      expect(exitCode).toBe(0)
      expect(stdout).toContain('Auto-detected version: 1.1.0 (type: minor)')
    })

    const decomposed = 'e\u0301'
    const composed = '\u00e9'

    it.each(pushModes)('pushes a decomposed branch, not its composed twin on an older commit (%s)', (mode) => {
      const repo = createReftableRepo()
      git(repo, 'config', 'core.precomposeUnicode', 'true')
      git(repo, 'branch', `rel-${composed}`, 'HEAD~1')
      const remote = checkoutWithRemote(repo, `rel-${decomposed}`)

      releaseAndPush(repo, mode)

      expectBranchAndTagPushed(repo, remote, `rel-${decomposed}`)
      expect(git(remote, 'rev-parse', 'refs/tags/v1.2.3-desktop-rc')).toBe(
        git(repo, 'rev-parse', `refs/heads/rel-${decomposed}`),
      )
    })

    it('auto-detects from a decomposed tag, not its composed twin after HEAD', () => {
      const repo = createReftableRepo()
      git(repo, 'config', 'core.precomposeUnicode', 'true')
      git(repo, 'update-ref', `refs/tags/v1.0.0-${decomposed}`, 'HEAD~1')
      git(
        repo,
        'update-ref',
        `refs/tags/v1.0.0-${composed}`,
        git(repo, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'side'),
      )

      const { exitCode, stdout } = runScript(repo, '--type', 'auto', '--dry-run')

      expect(exitCode).toBe(0)
      expect(stdout).toContain('Auto-detected version: 1.1.0 (type: minor)')
    })
  })

  it('commits the updated Cargo.lock with the version bump', () => {
    const repo = createRepo('v1.0.0')

    expect(runScript(repo, '--version', '1.2.3', '--platform', 'desktop').exitCode).toBe(0)

    expect(git(repo, 'show', 'v1.2.3-desktop-rc:src-tauri/Cargo.lock')).toBe('update --workspace')
  })

  it('stops before the commit and the tag when Cargo.lock cannot be updated', () => {
    const repo = createRepo('v1.0.0')
    const head = git(repo, 'rev-parse', 'HEAD')

    const result = Bun.spawnSync(
      ['bun', 'scripts/create-release.ts', '--version', '1.2.3', '--platform', 'desktop', '--push'],
      { cwd: repo, env: { ...gitEnv, FAKE_CARGO_EXIT: '101' }, stdout: 'pipe', stderr: 'pipe' },
    )

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr.toString()).toContain('Command failed: cargo update --workspace')
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)
    expect(git(repo, 'tag', '-l')).toBe('v1.0.0')
  })

  it('passes the precomposeUnicode override to every git call that reads or names a repository ref', () => {
    const repo = createRepo('v1.0.0')
    checkoutWithRemote(repo, 'release')
    const shim = join(dirname(repo), 'git-shim')
    const argvLog = join(dirname(repo), 'git-argv.log')
    const realGit = Bun.which('git')
    mkdirSync(shim)
    writeFileSync(join(shim, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${argvLog}'\nexec '${realGit}' "$@"\n`, {
      mode: 0o755,
    })

    const result = Bun.spawnSync(
      ['bun', 'scripts/create-release.ts', '--type', 'auto', '--platform', 'desktop', '--push'],
      { cwd: repo, env: { ...gitEnv, PATH: `${shim}:${gitEnv.PATH}` }, stdout: 'pipe', stderr: 'pipe' },
    )

    expect(result.exitCode).toBe(0)
    expect(readFileSync(argvLog, 'utf8').split('\n')).toEqual(
      expect.arrayContaining([
        '-c core.precomposeUnicode=false describe --tags --abbrev=0',
        '-c core.precomposeUnicode=false for-each-ref --merged=HEAD --format=%(refname)%00%(objecttype)%00%(tag) refs/tags',
        '-c core.precomposeUnicode=false log --encoding=UTF-8 --pretty=format:%s refs/tags/v1.0.0..HEAD',
        '-c core.precomposeUnicode=false symbolic-ref --quiet HEAD',
        '-c core.precomposeUnicode=false push origin refs/heads/release:refs/heads/release',
      ]),
    )
  })
})
