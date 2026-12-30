/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test } from 'bun:test'
import { portsToStart } from './ports-to-start'

const projectPorts = { consumer: [1424, 8005], oidc: [1421, 8002], artifact: [] }
const allPorts = [1424, 8005, 1421, 8002]

test.each([
  ['one named project', ['--project=oidc'], [1421, 8002]],
  ['several named projects', ['--project=oidc', '--shard=1/3', '--project=consumer'], [1421, 8002, 1424, 8005]],
  ['a nightly iPhone profile', ['--project=oidc-webkit-iphone'], [1421, 8002]],
  ['nightly profiles', ['--project=consumer-chromium-desktop', '--project=artifact-firefox-mobile'], [1424, 8005]],
  ['a project without servers', ['--project=artifact'], []],
  ['no named project', ['e2e/oidc-login.spec.ts'], allPorts],
  ['a name after a space', ['--project', 'oidc'], allPorts],
  ['both forms together', ['--project=oidc', '--project', 'consumer'], allPorts],
  ['a pattern', ['--project=oidc', '--project=con*'], allPorts],
])('picks the ports for %s', (_, args, ports) => {
  expect(portsToStart(projectPorts, ['bun', 'playwright', 'test', ...args])).toEqual(ports)
})
