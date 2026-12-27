/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * How a model test reads tool support from a refused request with tools, the same on the device's
 * probe and the server's org model test, so "unsupported" means one thing on both.
 */

/** Statuses that say nothing about tool support: auth, request timeout, rate limit. */
const nonVerdictStatuses: ReadonlySet<number> = new Set([401, 403, 408, 429])

/**
 * Whether a refused tools request is worth sending again without tools. Providers reject tools with
 * different statuses (Ollama and vLLM 400, OpenRouter 404, llama.cpp 500), so the verdict comes from
 * the retry succeeding, not the status.
 */
export const isToolRejectionStatus = (status: number | undefined): boolean =>
  status !== undefined && !nonVerdictStatuses.has(status)

/** A 5xx can be a passing outage as well as a rejection: only a second failure with tools counts. */
export const needsToolRejectionConfirmation = (status: number | undefined): boolean =>
  status !== undefined && status >= 500
