/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Name of the seeded skill that holds the FAQ. The chat prompt points to it by this name. */
export const aboutThunderboltSkillName = 'about-thunderbolt'

/** The published docs site, the one place the model is sent to read about Thunderbolt beyond the FAQ. */
export const thunderboltDocsUrl = 'https://thunderbolt.io/docs'

/** The repository on GitHub, for FAQ links to files the docs site does not publish. */
export const thunderboltRepoUrl = 'https://github.com/thunderbird/thunderbolt/blob/main'

/**
 * Who makes Thunderbolt and what it is not, in one sentence pair shared by the chat prompt and the skill row, so a
 * correction lands in both.
 */
export const thunderboltIdentity =
  'Thunderbolt is an open-source AI workspace from Thunderbird Technologies Corporation, the company behind the Thunderbird email client, funded by Mozilla. It is its own product, not part of Thunderbird.'
