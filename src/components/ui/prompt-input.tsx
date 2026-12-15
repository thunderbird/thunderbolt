/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { AutosizeTextarea, type AutosizeTextAreaRef } from '@/components/ui/autosize-textarea'
import { Button } from '@/components/ui/button'
import { type ChatThread } from '@/layout/sidebar/types'
import { cn } from '@/lib/utils'
import type { Model } from '@/types'
import { useLingui } from '@lingui/react/macro'
import { ArrowUp, Loader2, Square } from 'lucide-react'
import {
  type ChangeEvent,
  type ClipboardEvent,
  type FormEvent,
  forwardRef,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
  type UIEvent,
  useCallback,
  useRef,
} from 'react'
import { ModelSelector } from './model-selector'

type PromptInputProps = {
  value: string
  onChange: (value: string) => void
  placeholder?: string
  showSubmitButton?: boolean
  onSubmit?: () => void
  /** Overrides the default "enabled only when there's text" rule for the submit
   *  button and Enter — e.g. to allow sending an attachment with no typed text.
   *  Defaults to "there is non-whitespace text". */
  canSubmit?: boolean
  isLoading?: boolean
  autoFocus?: boolean
  className?: string
  submitOnEnter?: boolean
  noForm?: boolean
  /** Makes the whole composer non-interactive (blocks focus/Tab/Enter) — e.g.
   *  while voice mode covers it with an overlay. */
  inert?: boolean
  isStreaming?: boolean
  /** Stop was pressed and the turn is still unwinding. Swaps the stop icon for a
   *  spinner. The button stays pressable — stop is idempotent, and disabling it
   *  would remove the only escape hatch if the teardown stalls. */
  isStopping?: boolean
  onStop?: () => void
  footerStartElements?: ReactNode
  /** Rendered in the footer's right cluster, just before the submit button. */
  footerEndElements?: ReactNode
  /** Rendered in place of the (disabled) submit button when the composer is
   *  empty and idle (nothing to send, not streaming) — e.g. the voice-mode
   *  button that occupies the send slot until the user types or attaches. */
  emptyStateAction?: ReactNode
  // Model selection props - optional, only used in automation modal
  chatThread?: ChatThread | null
  models?: Model[]
  selectedModel?: Model | null
  onModelChange?: (modelId: string) => void
  /**
   * When provided, the textarea's own text is rendered transparent and this
   * overlay is layered above to paint highlighted skill tokens. Scroll is
   * kept in sync between the textarea and the overlay.
   */
  renderOverlay?: (value: string) => ReactNode
  /**
   * Optional slot rendered inside the textarea wrapper, above the textarea.
   * Used for the slash-autocomplete popup so it positions relative to the
   * input.
   */
  popoverSlot?: ReactNode
  /** Optional slot rendered at the top of the composer box, above the textarea
   *  (e.g. pending attachment preview cards). */
  headerSlot?: ReactNode
  /** Receives every keydown so callers can intercept ↑↓/Enter/Esc for autocomplete. */
  onTextareaKeyDown?: (e: KeyboardEvent<HTMLTextAreaElement>) => void
  /** Fires on selection change so callers can track the caret position. */
  onTextareaSelect?: (e: SyntheticEvent<HTMLTextAreaElement>) => void
  /** Fires on scroll so callers can sync overlays / popups. */
  onTextareaScroll?: (e: UIEvent<HTMLTextAreaElement>) => void
  /** Fires on paste so callers can intercept clipboard files (e.g. attachments). */
  onTextareaPaste?: (e: ClipboardEvent<HTMLTextAreaElement>) => void
}

/**
 * Reusable prompt input component with AutosizeTextarea
 * Model selection is optional - only shown when models prop is provided
 */
export const PromptInput = forwardRef<HTMLFormElement, PromptInputProps>(
  (
    {
      value = '',
      onChange,
      placeholder,
      showSubmitButton = true,
      onSubmit,
      canSubmit,
      isLoading = false,
      autoFocus = false,
      className = 'flex flex-col w-full gap-0 p-2',
      submitOnEnter = false,
      noForm = false,
      inert = false,
      isStreaming = false,
      isStopping = false,
      onStop,
      footerStartElements,
      footerEndElements,
      emptyStateAction,
      chatThread = null,
      models,
      selectedModel,
      onModelChange,
      renderOverlay,
      popoverSlot,
      headerSlot,
      onTextareaKeyDown,
      onTextareaSelect,
      onTextareaScroll,
      onTextareaPaste,
    },
    ref,
  ) => {
    const { t } = useLingui()
    const overlayRef = useRef<HTMLDivElement>(null)
    const textareaRef = useRef<AutosizeTextAreaRef>(null)
    // When the turn ends, Stop is replaced by another control. If it had keyboard focus, keep focus in the
    // composer: dropped on the page, it makes screen readers announce the window over "Response stopped".
    const keepFocusWhenStopLeaves = useCallback(
      (button: HTMLButtonElement) => () => {
        if (document.activeElement === button && button.matches(':focus-visible')) {
          queueMicrotask(() => textareaRef.current?.textArea.focus())
        }
      },
      [],
    )

    const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault()
      if (!isStreaming) {
        onSubmit?.()
      }
    }

    const handleTextareaChange = (e: ChangeEvent<HTMLTextAreaElement>) => onChange(e.target.value)

    // Whether a send is allowed right now — defaults to "there's text", but a
    // caller can widen it (e.g. an attachment with no text). Keeps the submit
    // button and the Enter key in agreement.
    const submittable = canSubmit ?? value.trim().length > 0

    const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
      onTextareaKeyDown?.(e)
      if (e.defaultPrevented) {
        return
      }
      if (!isStreaming && submitOnEnter && e.key === 'Enter' && !e.shiftKey && submittable) {
        e.preventDefault()
        onSubmit?.()
      }
    }

    const handleScroll = (e: UIEvent<HTMLTextAreaElement>) => {
      if (overlayRef.current) {
        overlayRef.current.scrollTop = e.currentTarget.scrollTop
      }
      onTextareaScroll?.(e)
    }

    const hasTextareaHooks = Boolean(renderOverlay || onTextareaKeyDown || onTextareaSelect || onTextareaScroll)

    const showModelSelect = models && models.length > 0 && onModelChange

    const submitButton =
      showSubmitButton &&
      (isStreaming ? (
        <Button
          type="button"
          variant="default"
          ref={keepFocusWhenStopLeaves}
          aria-label={isStopping ? t`Stopping` : t`Stop generating`}
          className="size-[var(--touch-height-control)] rounded-[var(--radius-control)] flex items-center justify-center flex-shrink-0"
          onClick={onStop}
        >
          {isStopping ? (
            <Loader2 className="size-[var(--icon-size-default)] animate-spin" />
          ) : (
            <Square className="size-[var(--icon-size-default)]" />
          )}
        </Button>
      ) : !submittable && emptyStateAction ? (
        emptyStateAction
      ) : (
        <Button
          type="submit"
          variant="default"
          aria-label={t`Send message`}
          className="size-[var(--touch-height-control)] rounded-[var(--radius-control)] flex items-center justify-center flex-shrink-0"
          disabled={isLoading || !submittable}
        >
          <ArrowUp className="size-[var(--icon-size-default)]" />
        </Button>
      ))

    const content = (
      <>
        {headerSlot}
        <div className="relative w-full">
          {popoverSlot}
          {renderOverlay && (
            <div
              ref={overlayRef}
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 z-10 overflow-hidden whitespace-pre-wrap break-words px-1 py-2 text-base leading-5 text-foreground"
            >
              {renderOverlay(value)}
            </div>
          )}
          <AutosizeTextarea
            ref={textareaRef}
            value={value}
            onChange={handleTextareaChange}
            onKeyDown={submitOnEnter || hasTextareaHooks ? handleKeyDown : undefined}
            onSelect={onTextareaSelect}
            onScroll={hasTextareaHooks ? handleScroll : undefined}
            onPaste={onTextareaPaste}
            aria-label={t`Message`}
            placeholder={placeholder ?? t`Say something…`}
            minHeight={42}
            maxHeight={240}
            autoFocus={autoFocus}
            className={cn(
              'w-full border-none bg-transparent focus-visible:ring-0 focus-visible:ring-offset-0 resize-none px-1 py-2 text-base leading-5',
              renderOverlay && 'text-transparent caret-foreground',
            )}
          />
        </div>

        <div className="flex items-end gap-2 w-full">
          {footerStartElements}

          {/* Keep the fixed-size actions outside the shrinking model/status text. */}
          <div className="ml-auto flex min-w-0 gap-2 items-center">
            {footerEndElements}
            {showModelSelect && (
              <ModelSelector
                chatThread={chatThread}
                models={models}
                selectedModel={selectedModel ?? null}
                onModelChange={onModelChange}
                side="top"
                align="end"
              />
            )}
          </div>
          {submitButton}
        </div>
      </>
    )

    const formElement = noForm ? (
      <div className={className} inert={inert}>
        {content}
      </div>
    ) : (
      <form ref={ref} onSubmit={handleSubmit} className={className} inert={inert}>
        {content}
      </form>
    )

    return formElement
  },
)

PromptInput.displayName = 'PromptInput'
