/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { ArrowUp, FileText, LogOut, Square, SquarePen, TextSelect } from 'lucide-react'
import { type KeyboardEvent, useEffect, useRef } from 'react'
import Markdown from 'react-markdown'
import logoSrc from './assets/logo.svg'
import type { ChatMessage } from './chat'
import { PageChip } from './page-chip'
import { usePageChip } from './use-page-chip'
import { useChatState } from './use-chat-state'

type ChatViewProps = {
  token: string
  onSignOut: () => void
  onUnauthorized: () => void
}

/**
 * Shown when the panel can't read the tab. In Chrome and Firefox the toolbar click grants access.
 * Safari's popover is that click already, so a missing page there means Safari is withholding access.
 */
const pageAccessHint =
  __BROWSER__ === 'safari'
    ? 'Thunderbolt can’t read this page. Allow it from the Thunderbolt button’s website access in Safari.'
    : 'To include this page, click the Thunderbolt button in the toolbar at the top of the window.'

const iconButtonClass =
  'flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40'

export const ChatView = ({ token, onSignOut, onUnauthorized }: ChatViewProps) => {
  const pageChip = usePageChip()
  const { state, handleSubmit, send, setInput, stop, clear } = useChatState(token, pageChip.readPage, onUnauthorized)
  const bottomRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' })
  }, [state.messages])

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      send()
    }
  }

  return (
    <>
      <header className="flex h-12 shrink-0 items-center gap-2 px-3">
        <img src={logoSrc} alt="" className="size-5" />
        <span className="font-heading text-base font-medium">Thunderbolt</span>
        <div className="ml-auto flex gap-1">
          <button
            type="button"
            className={iconButtonClass}
            onClick={clear}
            disabled={state.messages.length === 0}
            aria-label="New chat"
            title="New chat"
          >
            <SquarePen className="size-4" />
          </button>
          <button type="button" className={iconButtonClass} onClick={onSignOut} aria-label="Sign out" title="Sign out">
            <LogOut className="size-4" />
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-4 py-2" aria-live="polite">
        {state.messages.length === 0 ? (
          <EmptyState canReadPage={pageChip.tab !== null} />
        ) : (
          <div className="space-y-5 pb-4">
            {state.messages.map((message) =>
              message.role === 'user' ? (
                <UserMessage key={message.id} message={message} />
              ) : (
                <AssistantMessage key={message.id} message={message} />
              ),
            )}
          </div>
        )}
        {state.error && (
          <p className="mb-4 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-destructive">
            {state.error}
          </p>
        )}
        <div ref={bottomRef} />
      </div>

      <form className="shrink-0 px-3 pb-3" onSubmit={handleSubmit}>
        <div className="composer-surface flex flex-col gap-1 rounded-3xl border border-transparent p-2 shadow-glow transition-colors focus-within:border-border dark:shadow-none">
          {pageChip.tab ? (
            <PageChip tab={pageChip.tab} included={pageChip.included} onToggle={pageChip.toggle} />
          ) : (
            <p className="px-2 pt-1 text-xs text-muted-foreground">{pageAccessHint}</p>
          )}
          <textarea
            className="max-h-40 min-h-9 w-full resize-none bg-transparent px-2 py-1.5 outline-none [field-sizing:content] placeholder:text-muted-foreground"
            rows={1}
            aria-label="Message"
            placeholder="Ask Thunderbolt"
            autoFocus
            value={state.input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={handleKeyDown}
          />
          <div className="flex justify-end">
            {state.isStreaming ? (
              <button
                type="button"
                className="flex size-7 items-center justify-center rounded-[var(--radius-control)] bg-primary text-primary-foreground"
                onClick={stop}
                aria-label="Stop generating"
              >
                <Square className="size-3.5" />
              </button>
            ) : (
              <button
                type="submit"
                className="flex size-7 items-center justify-center rounded-[var(--radius-control)] bg-primary text-primary-foreground transition-opacity disabled:opacity-30"
                disabled={!state.input.trim()}
                aria-label="Send message"
              >
                <ArrowUp className="size-4" />
              </button>
            )}
          </div>
        </div>
      </form>
    </>
  )
}

const EmptyState = ({ canReadPage }: { canReadPage: boolean }) => (
  <div className="flex h-full flex-col items-center justify-center gap-4 pb-8 text-center">
    <div className="flex items-center gap-3">
      <img src={logoSrc} alt="" className="size-10 opacity-60" />
      <span className="font-heading text-2xl font-medium text-muted-foreground">Ask anything</span>
    </div>
    <p className="max-w-64 text-xs text-muted-foreground">
      {canReadPage ? 'Questions include the page you’re on. Select text to ask about just that part.' : pageAccessHint}
    </p>
  </div>
)

const UserMessage = ({ message }: { message: ChatMessage }) => (
  <div className="flex flex-col items-end gap-1">
    <div className="max-w-[85%] rounded-2xl bg-accent px-4 py-2.5 whitespace-pre-wrap dark:bg-secondary/60">
      {message.content}
    </div>
    {message.page && (
      <span className="flex max-w-[85%] items-center gap-1 text-xs text-muted-foreground">
        {message.page.kind === 'selection' ? (
          <TextSelect className="size-3 shrink-0" />
        ) : (
          <FileText className="size-3 shrink-0" />
        )}
        <span className="truncate">
          {message.page.kind === 'selection' ? 'Selection from ' : ''}
          {message.page.title}
        </span>
      </span>
    )}
  </div>
)

const AssistantMessage = ({ message }: { message: ChatMessage }) =>
  message.content ? (
    <div className="prose prose-sm max-w-none dark:prose-invert">
      <Markdown>{message.content}</Markdown>
    </div>
  ) : (
    <div className="flex gap-1 py-2" aria-label="Thinking">
      {[0, 150, 300].map((delay) => (
        <span
          key={delay}
          className="size-1.5 animate-pulse rounded-full bg-muted-foreground"
          style={{ animationDelay: `${delay}ms` }}
        />
      ))}
    </div>
  )
