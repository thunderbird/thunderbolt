/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Vite replaces __APP_VERSION__ at build time; bun test has no such step.
Object.assign(globalThis, { __APP_VERSION__: '0.0.0-test' })
