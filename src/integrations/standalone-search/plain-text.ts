/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Strips markup from provider text. Template contents stay inert; unlike DOMParser documents they cannot load
 *  snippet images or frames. */
export const plainText = (html: string): string => {
  const template = document.createElement('template')
  template.innerHTML = html
  return template.content.textContent ?? ''
}
