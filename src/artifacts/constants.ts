/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Name of the agent tool that renders an HTML artifact. Shared so the tool definition and the transcript grouping can't drift. */
export const renderHtmlToolName = 'render_html'

/** Floor and ceiling for a page-reported height. A page knows its own nonce, so it can't blow out the transcript. */
export const minArtifactHeightPx = 60
export const maxArtifactHeightPx = 20_000

/** Clamp a document-reported height to the range an inline card will honor. */
export const clampArtifactHeight = (height: number): number =>
  Math.min(maxArtifactHeightPx, Math.max(minArtifactHeightPx, Math.round(height)))
