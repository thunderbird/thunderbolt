/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useEffect, useState } from 'react'
import { signOut } from './api'
import { ChatView } from './chat-view'
import { SignInForm } from './sign-in-form'
import { clearToken, loadToken, saveToken } from './token-store'

/** `undefined` while the stored token is still loading. */
type Token = string | null | undefined

export const App = () => {
  const [token, setToken] = useState<Token>(undefined)

  useEffect(() => {
    loadToken().then(setToken)
  }, [])

  const handleSignedIn = async (newToken: string) => {
    await saveToken(newToken)
    setToken(newToken)
  }

  const forgetToken = async () => {
    await clearToken()
    setToken(null)
  }

  const handleSignOut = async () => {
    if (token) {
      await signOut(token).catch(() => undefined)
    }
    await forgetToken()
  }

  if (token === undefined) {
    return null
  }

  return (
    <main className="flex h-[var(--panel-height)] flex-col bg-background font-sans text-foreground">
      {token ? (
        <ChatView token={token} onSignOut={handleSignOut} onUnauthorized={forgetToken} />
      ) : (
        <SignInForm onSignedIn={handleSignedIn} />
      )}
    </main>
  )
}
