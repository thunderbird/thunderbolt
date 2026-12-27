/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { thunderboltDocsUrl, thunderboltRepoUrl } from './constants'

// A stand-in origin to resolve the FAQ's relative links against, as if the repository were served from its root.
const repoRoot = 'https://repo.invalid/'
const faqLocation = `${repoRoot}docs/faq.md`

/**
 * A Markdown inline link whose target is relative: `](target#anchor)`, where the target is not a URL with a scheme,
 * not root-relative and not an in-page `#anchor`. Captures the target and the optional anchor.
 */
const relativeLink = /\]\((?![a-z][a-z0-9+.-]*:|\/|#)([^)\s#]+)(#[^)\s]*)?\)/gi

/**
 * Where a repository file is published: a Markdown page under `docs/` on the docs site, with the route
 * `computeSlug` gives it in `web/src/loaders/repo-docs-loader.ts`, and anything else, `docs/internals/` included
 * (that loader's `unpublishedDirs`), on GitHub.
 */
const publishedUrl = (repoPath: string): string => {
  const docsPage = repoPath.match(/^docs\/(.+)\.md$/i)?.[1]
  if (!docsPage || /^internals\//i.test(docsPage)) {
    return `${thunderboltRepoUrl}/${repoPath}`
  }
  const parts = docsPage.toLowerCase().split('/')
  const route = ['readme', 'index'].includes(parts.at(-1) ?? '') ? parts.slice(0, -1) : parts
  return route.length > 0 ? `${thunderboltDocsUrl}/${route.join('/')}` : thunderboltDocsUrl
}

/**
 * Point the FAQ's relative links, written for `docs/faq.md` in the repository, at absolute URLs the model can give
 * the user: published docs pages at the docs site, every other file at GitHub.
 */
export const rewriteFaqLinks = (faq: string): string =>
  faq.replace(relativeLink, (_match, target: string, anchor: string = '') => {
    const repoPath = decodeURI(new URL(target, faqLocation).pathname.slice(1))
    return `](${publishedUrl(repoPath)}${anchor})`
  })

const preamble = `# About Thunderbolt

The FAQ below is Thunderbolt's own documentation, shipped with this version of the app. Answer questions about Thunderbolt from it.

- The FAQ is written for the people who deploy Thunderbolt, so its "you" is an operator. Rephrase it for the user. Where it says something is configurable (models, sign-in, limits, data retention), say it depends on how the app was set up for them rather than stating what their setup is.
- If the FAQ does not answer the question, read a page under ${thunderboltDocsUrl} with \`fetch_content\` when you have it, and otherwise say you cannot check. Other sites, GitHub included, are not a source of product facts. Never fill a gap from memory: your training data predates Thunderbolt and often confuses it with Thunderbird.
- Link to the pages below when they help the user go further.

---

`

/** The `about-thunderbolt` skill's instructions: how to use the FAQ, then the FAQ with absolute links. */
export const buildAboutThunderboltManual = (faq: string): string => `${preamble}${rewriteFaqLinks(faq).trim()}\n`
