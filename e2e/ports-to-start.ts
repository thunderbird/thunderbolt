/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The ports of the servers a Playwright run needs. Booting them all takes over a minute, so a run that names its
 * projects (`--project=<name>`) starts only theirs. Any other form (`--project <name>`, a pattern) starts them all.
 */
export const portsToStart = (projectPorts: Record<string, number[]>, argv: string[]): number[] => {
  const names = argv.flatMap((arg) => arg.match(/^--project=(.+)/)?.[1] ?? [])
  // Nightly profiles such as admin-firefox-mobile use the same servers as the base project.
  const projects = names.map((name) => name.replace(/-(?:chromium|firefox|webkit)-(?:desktop|mobile|iphone)$/, ''))
  if (projects.length === 0 || argv.includes('--project') || projects.some((name) => !(name in projectPorts))) {
    return Object.values(projectPorts).flat()
  }
  return projects.flatMap((name) => projectPorts[name])
}
