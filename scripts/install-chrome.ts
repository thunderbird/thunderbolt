/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { appendFileSync } from 'node:fs'
import {
  Browser,
  type BrowserPlatform,
  detectBrowserPlatform,
  install,
  type InstalledBrowser,
  type InstallOptions,
  resolveBuildId,
} from '@puppeteer/browsers'
import { $ } from 'bun'
import { type ChromeChannel, getChromeCacheDir, parseChannel } from './chrome'

type InstallChromeDeps = {
  platform: BrowserPlatform | undefined
  cacheDir: string
  install: (options: InstallOptions & { unpack?: true }) => Promise<InstalledBrowser>
  resolveBuildId: typeof resolveBuildId
  /** Defaults to Stable. */
  channel?: ChromeChannel
}

/** Install the current Chrome for Testing build of a channel and point the cached channel alias at it. */
export const installChrome = async ({
  platform,
  cacheDir,
  install,
  resolveBuildId,
  channel = 'stable',
}: InstallChromeDeps) => {
  if (!platform) {
    throw new Error(`Chrome for Testing does not support ${process.platform}/${process.arch}`)
  }
  const buildId = await resolveBuildId(Browser.CHROME, platform, channel)
  const browser = await install({
    cacheDir,
    browser: Browser.CHROME,
    platform,
    buildId,
    buildIdAlias: channel,
    downloadProgressCallback: 'default',
  })
  // install() returns before updating aliases on a cache hit (@puppeteer/browsers 3.2.6); drop this once it doesn't.
  const metadata = browser.readMetadata()
  browser.writeMetadata({ ...metadata, aliases: { ...metadata.aliases, [channel]: buildId } })
  return { buildId, executablePath: browser.executablePath }
}

if (import.meta.main) {
  const channel = parseChannel(process.argv)
  if (process.argv.includes('--with-deps') && process.platform === 'linux') {
    await $`bunx playwright install-deps chromium`
  }
  // Playwright records video in Chrome with its own FFmpeg build, which only `playwright install` downloads.
  await $`bunx playwright install ffmpeg`
  const { buildId, executablePath } = await installChrome({
    platform: detectBrowserPlatform(),
    cacheDir: getChromeCacheDir(),
    install,
    resolveBuildId,
    channel,
  })
  console.log(`Chrome ${channel} ${buildId}: ${executablePath}`)
  // Only Stable: every consumer of this variable means the browser the e2e suite runs on.
  if (process.env.GITHUB_ENV && channel === 'stable') {
    appendFileSync(process.env.GITHUB_ENV, `THUNDERBOLT_CHROME_EXECUTABLE=${executablePath}\n`)
  }
}
