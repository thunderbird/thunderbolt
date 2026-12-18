/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const main = 'src-tauri/gen/android/app/src/main'
const pluginPath = `${main}/java/net/thunderbird/thunderbolt/PlatformUtilsPlugin.kt`
const prodActivityPath = `${main}/java/net/thunderbird/thunderbolt/MainActivity.kt`
const devActivityPath = `${main}/java/net/thunderbird/thunderbolt/dev/MainActivity.kt`
const manifestPath = `${main}/AndroidManifest.xml`

const pluginSource = 'package net.thunderbird.thunderbolt\n\nclass PlatformUtilsPlugin\n'
const activitySource =
  'package net.thunderbird.thunderbolt\n\nclass MainActivity : TauriActivity() {\n  fun resizeAboveKeyboard() {}\n}\n'

const voiceBlock = `    <!-- Voice mode: record from the microphone for speech-to-text. -->
    <uses-permission android:name="android.permission.RECORD_AUDIO" />
    <uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />
    <uses-feature android:name="android.hardware.microphone" android:required="false" />
`

const manifestWith = (voice: string) => `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />
${voice}
    <!-- AndroidTV support -->
    <uses-feature android:name="android.software.leanback" android:required="false" />
</manifest>
`

/** Stands in for `bun tauri android init --config …`: writes the scaffold generated for the `.dev` identifier. */
const fakeBun = `#!/usr/bin/env bash
[ "$1 $2 $3" = "tauri android init" ] || exit 1
main=${main}
mkdir -p $main/java/net/thunderbird/thunderbolt/dev
printf 'package net.thunderbird.thunderbolt.dev\\n\\nclass MainActivity : TauriActivity()\\n' > ${devActivityPath}
cat > ${manifestPath} <<'EOF'
${manifestWith('')}EOF
`

const write = (repo: string, path: string, content: string) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true })
  writeFileSync(join(repo, path), content)
}

const read = (repo: string, path: string) => readFileSync(join(repo, path), 'utf8')

const git = (repo: string, ...args: string[]) => {
  const result = Bun.spawnSync(
    ['git', '-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd: repo },
  )
  expect(result.exitCode).toBe(0)
}

/** A repo whose HEAD holds the committed hand-maintained sources, with the real script copied in. */
const createRepo = (manifest: string) => {
  const repo = mkdtempSync(join(tmpdir(), 'android-dev-init-'))
  git(repo, 'init', '-q')
  write(repo, pluginPath, pluginSource)
  write(repo, prodActivityPath, activitySource)
  write(repo, manifestPath, manifest)
  write(repo, 'src-tauri/tauri.dev.conf.json', '{}')
  mkdirSync(join(repo, 'scripts'))
  copyFileSync(join(import.meta.dir, 'android-dev-init.sh'), join(repo, 'scripts/android-dev-init.sh'))
  mkdirSync(join(repo, 'bin'))
  writeFileSync(join(repo, 'bin/bun'), fakeBun)
  chmodSync(join(repo, 'bin/bun'), 0o755)
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'init')
  return repo
}

const runInit = (repo: string) =>
  Bun.spawnSync(['bash', 'scripts/android-dev-init.sh'], {
    cwd: repo,
    env: { ...process.env, PATH: `${join(repo, 'bin')}:${process.env.PATH}` },
  })

describe('android-dev-init.sh', () => {
  let repo: string

  beforeEach(() => {
    repo = createRepo(manifestWith(voiceBlock))
  })

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true })
  })

  it('carries the plugin, the activity body and the voice block into the dev scaffold', () => {
    expect(runInit(repo).exitCode).toBe(0)

    // Rust registers the plugin by its production package, so it stays at that path.
    expect(read(repo, pluginPath)).toBe(pluginSource)

    // The activity keeps the package the scaffold was generated for, with our body.
    const activity = read(repo, devActivityPath)
    expect(activity).toContain('package net.thunderbird.thunderbolt.dev\n')
    expect(activity).toContain('resizeAboveKeyboard')
    expect(existsSync(join(repo, prodActivityPath))).toBe(false)

    const manifest = read(repo, manifestPath)
    expect(manifest).toContain('android.permission.RECORD_AUDIO')
    expect(manifest).toContain('android.permission.MODIFY_AUDIO_SETTINGS')
    expect(manifest).toContain('android.hardware.microphone')
    expect(manifest).toContain('android.software.leanback')
    expect(manifest.split('RECORD_AUDIO')).toHaveLength(2)
    expect(manifest.indexOf('permission.INTERNET')).toBeLessThan(manifest.indexOf('RECORD_AUDIO'))
  })

  it('keeps uncommitted edits to the plugin', () => {
    write(repo, pluginPath, `${pluginSource}// local edit\n`)

    expect(runInit(repo).exitCode).toBe(0)

    expect(read(repo, pluginPath)).toContain('// local edit')
  })

  it('restores from HEAD when an earlier re-init already deleted the files', () => {
    rmSync(join(repo, pluginPath))
    rmSync(join(repo, prodActivityPath))

    expect(runInit(repo).exitCode).toBe(0)

    expect(read(repo, pluginPath)).toBe(pluginSource)
    expect(read(repo, devActivityPath)).toContain('resizeAboveKeyboard')
  })

  it('fails before deleting anything when the committed manifest has no voice block', () => {
    write(repo, manifestPath, manifestWith(''))
    git(repo, 'commit', '-q', '-am', 'drop voice block')

    const result = runInit(repo)

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr.toString()).toContain('No voice-mode block')
    expect(read(repo, pluginPath)).toBe(pluginSource)
  })
})
