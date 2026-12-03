/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { diffWords } from './diff-words'

const segmentClasses = {
  same: '',
  removed: 'rounded-sm bg-destructive/20 line-through',
  added: 'rounded-sm bg-green-500/20',
}

/** `after` as an inline word diff against `before`: only the words removed are struck through, only those added highlighted. */
export const DiffText = ({ before, after }: { before: string; after: string }) =>
  diffWords(before, after).map(({ type, text }, index) => (
    <span key={index} className={segmentClasses[type]}>
      {text}
    </span>
  ))
