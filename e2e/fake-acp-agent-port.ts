/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** The port the fake ACP agent (`backend/src/test-utils/fake-acp-agent.ts`) answers on in e2e runs. */
export const fakeAcpAgentPort = process.env.FAKE_ACP_AGENT_PORT ?? '9887'
