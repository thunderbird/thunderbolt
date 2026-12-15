/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { join } from 'node:path'

/** The app under audit. */
export const baseUrl = new URL(process.env.A11Y_BASE_URL ?? 'http://localhost:1420')

/** One finding per line, written by the checks and read by the report. */
export const resultsPath = join(import.meta.dirname, '..', 'results.jsonl')

/** Coverage notes and per-screen progress markers, written by the audit and read by the report. */
export const notesPath = join(import.meta.dirname, '..', 'notes.jsonl')
