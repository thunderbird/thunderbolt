/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useState } from 'react'
import { useLingui } from '@lingui/react/macro'
import { isMacDesktop } from '@/lib/platform'
import { chooseLocalFiles, revokeLocalFiles, useLocalFilesStore } from './connection'

/** Composer-scoped folder controls; only the selected chat can use its grant. */
export const useLocalFileShareState = (chatThreadId: string, enabled: boolean) => {
  const { t } = useLingui()
  const grant = useLocalFilesStore((state) => (state.grant?.chatThreadId === chatThreadId ? state.grant : null))
  const picking = useLocalFilesStore((state) => state.picking)
  const [error, setError] = useState<{ thread: string; message: string } | null>(null)
  const canChoose = isMacDesktop() && enabled && !picking
  const clearError = () => setError(null)
  const choose = async () => {
    if (!canChoose) {
      return
    }
    clearError()
    try {
      await chooseLocalFiles(chatThreadId, t`Choose a folder to share with this chat.`, t`Share Folder`)
    } catch {
      setError({
        thread: chatThreadId,
        message: t`Could not share the folder. Choose an existing folder inside your home folder and check Thunderbolt’s permissions.`,
      })
    }
  }
  const revoke = async () => {
    if (!grant) {
      return
    }
    clearError()
    try {
      await revokeLocalFiles()
    } catch {
      setError({
        thread: chatThreadId,
        message: t`Could not close folder access. Quit Thunderbolt to end the session.`,
      })
    }
  }
  return {
    grant,
    canChoose,
    picking,
    choose,
    revoke,
    clearError,
    error: error?.thread === chatThreadId ? error.message : null,
  }
}
