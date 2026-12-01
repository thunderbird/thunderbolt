/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useConfigCapability } from '@/hooks/use-config-capability'
import { agentAcceptsAttachments, isAgentAvailable as isAgentAvailable_default } from '@/acp/agent-availability'
import { preloadAgentConnection } from '@/acp/adapter-cache'
import { useChatStore, useCurrentChatSession } from '@/chats/chat-store'
import { usePendingQuotes, usePendingQuotesStore } from '@/chats/pending-quotes-store'
import { mergeIntoDraft, useConsumePendingPrompt } from '@/chats/pending-prompt-store'
import { useCreateItem } from '@/components/create-item/context'
import { estimateTokensForLength, estimateTokensForText } from '@/ai/tokenizers'
import { useContextTracking as useContextTracking_default } from '@/hooks/use-context-tracking'
import { useIsMobile as useIsMobile_default } from '@/hooks/use-mobile'
import { isMobile as isPlatformMobile } from '@/lib/platform'
import {
  filesAtPaths,
  httpLinks,
  readCopiedFiles as readCopiedFiles_default,
  readsFilesByPath as readsFilesByPath_default,
  type PathFile,
} from '@/lib/native-files'
import { trackEvent as trackEvent_default } from '@/lib/posthog'
import { appendSlashToken } from '@/skills/compose-chat-input'
import { buildDisplayNameToSlug, tokenForSkill } from '@/skills/display'
import { renderHighlightedSkillTokens, type SkillStatusClassifier } from '@/skills/highlight-skill-tokens'
import {
  chipMarker,
  deleteSkillTokenAt,
  foldPendingSigils,
  normalizeSkillTokensToSlugs,
} from '@/skills/parse-skill-tokens'
import { resolveSkillTokenSkills } from '@/skills/resolve-skill-system-messages'
import { SlashPopup } from '@/skills/slash-popup'
import { trackSkillEvent } from '@/skills/telemetry'
import { useSlashCommand } from '@/skills/use-slash-command'
import { useAgentCommands } from '@/acp/agent-commands-store'
import { useAcpSessionStore } from '@/acp/session-state-store'
import { sessionConfigKey } from '@/acp/session-config-store'
import { useWarmAcpCommands as useWarmAcpCommands_default } from '@/chats/use-warm-acp-commands'
import {
  useEnabledSkills as useEnabledSkills_default,
  useLibrarySkills as useLibrarySkills_default,
  useOrgSkills as useOrgSkills_default,
} from '@/skills/use-skills'
import { type AttachmentData, type Model, type Skill } from '@/types'
import { useChat as useChat_default } from '@ai-sdk/react'
import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import { messageBookkeepingThrottleMs } from '@/chats/chat-throttle'
import { getTurnActivity } from '@/chats/turn-activity'
import { isPrivateAutoRunBlocked } from '@/chats/private-thread'
import { useDraftInput } from '@/hooks/use-draft-input'
import { AnimatePresence } from 'framer-motion'
import { AlertCircle, Loader2 } from 'lucide-react'
import {
  type ClipboardEvent,
  type KeyboardEvent,
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useLocation as useLocation_default, useNavigate as useNavigate_default } from 'react-router'
import { ChatAddMenu } from './chat-add-menu'
import { ChatSkillsBar } from './chat-skills-bar'
import { ContextOverflowModal } from '../context-overflow-modal'
import { ContextUsageIndicator, useCompactionSummaryState } from '../context-usage'
import { supportsPiCompaction } from '@/acp/built-in-model-support'
import { PromptInput } from '../ui/prompt-input'
import { EffortSelector } from './effort-selector'
import { ChatModelPicker } from './chat-model-picker'
import { ChatAttestation } from './attestation'
import { buildAttachmentPart } from '@/lib/attachments'
import { collapseTextSelectionToEnd } from '@/lib/focus'
import { hasAssistantContent } from '@/lib/message-utils'
import { buildQuotePart } from '@/lib/quotes'
import { QuoteChip } from './quote-chip'
import { deleteAttachment, putAttachment } from '@/lib/file-blob-storage'
import { docxMime, pptxMime, resolveTextMimeType, xlsxMime } from '@/files/transformers'
import { maybeCompressAttachment } from '@/files/compress/compress-attachment'
import { VoiceModeButton } from '@/voice/ui/voice-mode-button'
import { VoiceModeComposer } from '@/voice/ui/voice-mode-composer'
import { useVoiceSession } from '@/voice/ui/use-voice-session'
import { FileCard } from './file-card'
import { useNativeFileDrop as useNativeFileDrop_default } from './use-native-file-drop'
import { preloadChatMessageList } from './chat-messages-loader'
import { isBuiltInAgent } from '@/defaults/agents'
import { selectOfferedSkillRows, skillInstructionLength } from '@/defaults/skills'
import { composerSkillRows } from '@/skills/composer-skill-rows'
import { unshadowedOrgSkills } from '@/skills/org-skills'
import { useAppName } from '@/lib/branding-selectors'
import { selectConfigSettled, selectMinimalMode, useConfigStore } from '@/api/config-store'
import { useBuiltInAgentIncluded } from '@/org/agent-policies'
import { isModelReady, matchesThreadConfidentiality } from '@/settings/models/model-policy'
import { isOrgModelId } from '@shared/org-model-id'
import { useModelNeedsSetup } from './use-model-needs-setup'
import { usePersonalModelsAllowed } from '@/org/model-policies'
import { ComposerAlert } from './composer-alert'
import { ImageSupportNotice } from './image-support-notice'
import { useImageSupportCheck as useImageSupportCheck_default } from './use-image-support-check'

/** Max size for a chat attachment stored locally and sent to the agent. */
const maxAttachmentBytes = 25 * 1024 * 1024
const maxAttachmentCount = 10

/** Mime types accepted as attachments. PDFs and images deliver natively to
 *  capable models; plain-text types (txt / md / csv / json), xlsx and pptx deliver
 *  as text; docx (and a native file a model rejects) auto-remediate to text/images. */
const acceptedAttachmentMimeTypes = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  docxMime,
  xlsxMime,
  pptxMime,
  'text/markdown',
  'text/plain',
  'text/csv',
  'application/json',
])

/** Extension fallback for when the browser reports an empty/odd mime type
 *  (common for .md). */
const acceptedAttachmentExtensions = [
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.docx',
  '.xlsx',
  '.pptx',
  '.md',
  '.markdown',
  '.txt',
  '.csv',
  '.json',
]

/** `accept` attribute string for the file picker. */
const attachmentAcceptAttr = [...acceptedAttachmentMimeTypes, ...acceptedAttachmentExtensions].join(',')

/** True for ArrowRight at the end of the text or ArrowLeft at the start, where the caret cannot move. */
const isArrowAtBoundary = (key: string, ta: HTMLTextAreaElement): boolean => {
  if (ta.selectionStart !== ta.selectionEnd) {
    return false
  }
  if (key === 'ArrowRight') {
    return ta.selectionStart === ta.value.length
  }
  return key === 'ArrowLeft' && ta.selectionStart === 0
}

/** Caret target when an unmodified arrow would step onto a chip marker (zero-width, so the step is invisible). */
const caretPastChipMarker = (e: KeyboardEvent<HTMLTextAreaElement>, ta: HTMLTextAreaElement): number | null => {
  if (e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || ta.selectionStart !== ta.selectionEnd) {
    return null
  }
  const caret = ta.selectionStart
  if (e.key === 'ArrowRight' && ta.value[caret] === chipMarker) {
    return Math.min(ta.value.length, caret + 2)
  }
  return e.key === 'ArrowLeft' && ta.value[caret - 1] === chipMarker ? Math.max(0, caret - 2) : null
}

const isAcceptedAttachment = (file: Pick<File, 'name' | 'type'>): boolean =>
  acceptedAttachmentMimeTypes.has(file.type) ||
  acceptedAttachmentExtensions.some((ext) => file.name.toLowerCase().endsWith(ext))

/**
 * Normalize a file's MIME before it is stored.
 *
 * Load-bearing, not cosmetic: a `.md` commonly arrives with an **empty** `type`,
 * and `defaultDeliveryMode('')` routes an attachment as *native bytes* — which a
 * model can't read. Resolving to `text/plain` here makes it deliver as text.
 */
const attachmentMimeType = (file: File): string => resolveTextMimeType(file.name, file.type)

/** Clipboard files (e.g. a pasted screenshot) often arrive with an empty name.
 *  Give them a stable, extension-bearing filename so the chip renders and the
 *  extension-based accept check has something to work with. */
const withClipboardFilename = (file: File, index: number): File => {
  if (file.name) {
    return file
  }
  const ext = file.type.split('/')[1] ?? 'png'
  return new File([file], `pasted-image-${Date.now()}-${index}.${ext}`, { type: file.type })
}

/** The files a file manager copied, or none when the clipboard cannot be read. */
const copiedFilesOrNone = async (readCopiedFiles: typeof readCopiedFiles_default) => {
  try {
    return await readCopiedFiles()
  } catch (error) {
    console.error('Failed to read the files a file manager copied:', error)
    return []
  }
}

const connectionFailed = msg`Connection failed`

/** Wraps a server-supplied string as a descriptor with no catalog entry, so the
 *  caller has one type to resolve: `i18n._` returns it verbatim on a miss. */
const asDescriptor = (message: string): MessageDescriptor => ({ id: message, message })

/**
 * Extract a human-readable display string from a connection error.
 * Handles JSON-RPC error messages (which have nested data.message),
 * plain strings, and generic Error objects.
 */
const extractErrorDisplay = (error: Error | null | undefined): MessageDescriptor => {
  if (!error?.message) {
    return connectionFailed
  }

  try {
    const parsed = JSON.parse(error.message)
    const message = parsed?.data?.message ?? parsed?.data?.details ?? parsed?.message
    if (typeof message === 'string') {
      return asDescriptor(message)
    }
  } catch {
    // Not JSON — use the raw message
  }

  return asDescriptor(error.message)
}

export type ChatPromptInputRef = {
  focus: () => void
  setInput: (text: string) => void
}

type ChatPromptInputProps = {
  useNavigate?: typeof useNavigate_default
  useLocation?: typeof useLocation_default
  useChat?: typeof useChat_default
  useContextTracking?: typeof useContextTracking_default
  trackEvent?: typeof trackEvent_default
  useIsMobile?: typeof useIsMobile_default
  useLibrarySkills?: typeof useLibrarySkills_default
  useEnabledSkills?: typeof useEnabledSkills_default
  useOrgSkills?: typeof useOrgSkills_default
  /** Inject for tests that need to drive the unavailable-agent fallback. */
  isAgentAvailable?: typeof isAgentAvailable_default
  useImageSupportCheck?: typeof useImageSupportCheck_default
  /** Inject for tests that select a non-built-in agent, so the warm-up never dials it. */
  useWarmAcpCommands?: typeof useWarmAcpCommands_default
  /** Inject for tests of the Linux path, where files dragged or copied from the OS arrive by path. */
  readsFilesByPath?: typeof readsFilesByPath_default
  readCopiedFiles?: typeof readCopiedFiles_default
  useNativeFileDrop?: typeof useNativeFileDrop_default
}

const ChatPromptInputComponent = forwardRef<ChatPromptInputRef, ChatPromptInputProps>(
  (
    {
      useNavigate = useNavigate_default,
      useLocation = useLocation_default,
      useChat = useChat_default,
      useContextTracking = useContextTracking_default,
      trackEvent = trackEvent_default,
      useIsMobile = useIsMobile_default,
      useLibrarySkills = useLibrarySkills_default,
      useEnabledSkills = useEnabledSkills_default,
      useOrgSkills = useOrgSkills_default,
      isAgentAvailable = isAgentAvailable_default,
      useImageSupportCheck = useImageSupportCheck_default,
      useWarmAcpCommands = useWarmAcpCommands_default,
      readsFilesByPath = readsFilesByPath_default,
      readCopiedFiles = readCopiedFiles_default,
      useNativeFileDrop = useNativeFileDrop_default,
    },
    ref,
  ) => {
    const { i18n, t } = useLingui()
    const navigate = useNavigate()
    const location = useLocation()
    const { openCreateItem } = useCreateItem()
    /** Opens route-preserving skill creation pre-filled with an unknown token's slug. */
    const openCreateSkill = (initialName: string) => openCreateItem({ kind: 'skill', initialName })

    const { isMobile } = useIsMobile()

    const {
      chatInstance,
      chatThread,
      connectionStatus,
      connectionError,
      id: chatThreadId,
      retryCount,
      retriesExhausted,
      stopping,
      compactionStatus,
      selectedAgent,
      selectedModel,
    } = useCurrentChatSession()
    // Bound to a local so the catalog placeholder is named `{agentName}` — a
    // member expression inside a macro extracts as positional `{0}`.
    const agentName = selectedAgent.name

    const {
      messages,
      status,
      stop,
      sendMessage,
      error: chatError,
    } = useChat({
      chat: chatInstance,
      experimental_throttle: messageBookkeepingThrottleMs,
    })
    const summaryView = useCompactionSummaryState(messages)

    const { skills: storedSkills } = useLibrarySkills()
    const { orgSkills, orgSkillIds } = useOrgSkills()
    // The Office skills teach the built-in agent's `run_office_script`, which a model without tools and every other
    // agent lack. The send paths leave them out there, so the menu, the highlight, the token estimate and the pinned
    // chips do too. Where they are offered, an Office row owns its name, as it does on the send path.
    const officeSkillsUsable = isBuiltInAgent(selectedAgent) && selectedModel.toolUsage !== 0
    // Org skills reach the built-in agent only; a member's own skill keeps its slug and its name.
    const library = useMemo(
      () =>
        selectOfferedSkillRows(
          composerSkillRows({
            agent: selectedAgent,
            personalSkills: storedSkills,
            orgSkills: unshadowedOrgSkills(storedSkills, orgSkills),
          }),
          officeSkillsUsable,
        ),
      [officeSkillsUsable, storedSkills, orgSkills, selectedAgent],
    )
    // A sealed org agent takes none of the member's skills, so the composer offers none: no skills bar,
    // no highlight, no skill rows in the slash menu. The agent's own commands stay.
    const isSealedAgent = selectedAgent.orgCategory === 'sealed'
    const offeredLibrary = useMemo(() => (isSealedAgent ? [] : library), [isSealedAgent, library])
    const librarySkillIds = useMemo(() => new Set(offeredLibrary.map(({ id }) => id)), [offeredLibrary])
    const { isEnabled } = useEnabledSkills()
    // Minimal mode treats `/` as ordinary text: no popup, token resolution,
    // highlighting or token-aware editing (resolution is gated in
    // `resolveSkillTokenInstructions`).
    const minimalMode = useConfigCapability(selectMinimalMode)
    const configSettled = useConfigStore(selectConfigSettled)
    const skillBySlug = useMemo(() => new Map(offeredLibrary.map((s) => [s.name, s])), [offeredLibrary])
    // Display-title → slug, for the whole library (disabled skills still
    // highlight as amber chips). The composer shows `/Daily Brief`; the model
    // and stored message get `/daily-brief` via send-time normalization.
    const displayNameToSlug = useMemo(() => buildDisplayNameToSlug(offeredLibrary), [offeredLibrary])
    const enabledSlugs = useMemo(
      () => new Set(offeredLibrary.filter((s) => isEnabled(s.id)).map((s) => s.name)),
      [offeredLibrary, isEnabled],
    )
    const isValidSkillSlug = useCallback((slug: string) => enabledSlugs.has(slug), [enabledSlugs])

    // Commands the connected ACP agent advertises — surfaced in the slash menu
    // as external suggestions alongside the user's own skills, and treated as
    // valid slugs by the highlighter so they don't render red.
    const agentCommands = useAgentCommands(selectedAgent.id)
    const agentCommandNames = useMemo(() => new Set(agentCommands.map((c) => c.name)), [agentCommands])

    const classifySkill = useCallback<SkillStatusClassifier>(
      (slug) => {
        const skill = skillBySlug.get(slug)
        if (skill) {
          return isEnabled(skill.id)
            ? { status: 'enabled', skillId: skill.id }
            : { status: 'disabled', skillId: skill.id }
        }
        // No user skill by that name — but an external command advertised by the
        // connected agent is still a valid slug, so treat it as enabled rather
        // than flagging it unknown (red, with a "Create it" popover).
        if (agentCommandNames.has(slug)) {
          return { status: 'enabled' }
        }
        return { status: 'unknown' }
      },
      [skillBySlug, isEnabled, agentCommandNames],
    )

    // Show the Stop button whenever the thread is busy — the same signal
    // `ChatMessages` uses for its loading spinner, so the two stay in sync.
    const { isActive, isStopping } = getTurnActivity({
      status,
      lastMessage: messages[messages.length - 1],
      hasChatError: chatError != null,
      retriesExhausted,
      retryCount,
      stopRequested: stopping,
    })
    const compacting = compactionStatus === 'compacting'
    const isBusy = isActive || compacting
    const builtIn = isBuiltInAgent(selectedAgent)
    const acpSession = useAcpSessionStore((state) =>
      state.sessions.get(sessionConfigKey(selectedAgent.id, chatThreadId)),
    )
    const compactCommand = acpSession?.commands.find((command) => command.name === 'compact')
    const canCompact =
      !!chatInstance.compactContext && (builtIn ? supportsPiCompaction(selectedModel) : !!compactCommand)
    const isConnecting = connectionStatus === 'connecting'
    const isConnectionError = connectionStatus === 'error' && connectionError != null

    // isMobile = viewport is narrow (responsive breakpoint, e.g. desktop browser resized small)
    // isPlatformMobile() = native platform is iOS/Android (Tauri mobile app)
    // Either condition means we prefer mobile-style input where Enter inserts a newline.
    const shouldInsertNewlineOnEnter = isMobile || isPlatformMobile()

    // Use a stable "new" key for unsaved chats so the draft persists across /chats/new navigations
    const draftKey = chatThread ? chatThreadId : 'new'
    const [showOverflowModal, setShowOverflowModal] = useState(false)
    const isNewChat = !chatThread
    const [input, setInput, clearDraft] = useDraftInput(draftKey, { persist: !isNewChat })
    const [attachments, setAttachments] = useState<AttachmentData[]>([])
    const [attachError, setAttachError] = useState<string | null>(null)
    // Quote-reply passages pulled in from the "Reply" button on a response. Held
    // in a per-thread store (not local state) so that button — which lives deep
    // in the message list — can add to the composer without prop-drilling.
    const quotes = usePendingQuotes(chatThreadId)
    const removeQuote = usePendingQuotesStore((s) => s.removeQuote)
    const setQuotes = usePendingQuotesStore((s) => s.setQuotes)
    const clearQuotes = usePendingQuotesStore((s) => s.clearQuotes)
    const modelName = selectedModel.name
    const imageSupport = useImageSupportCheck({
      model: selectedModel,
      attachments,
      messages,
      hasDraft: input.trim().length > 0 || attachments.length > 0 || quotes.length > 0,
      enabled: isBuiltInAgent(selectedAgent),
    })
    // Hold the send while the model's image support is being checked or rules out the attached image.
    const imageSupportBlocksSend = imageSupport.notice !== undefined
    const [isDragging, setIsDragging] = useState(false)
    const fileInputRef = useRef<HTMLInputElement>(null)
    const dropZoneRef = useRef<HTMLDivElement>(null)
    const acceptsAttachments = agentAcceptsAttachments(selectedAgent)
    // Files queued before the chat landed on an agent that takes none (discovery moved
    // it, or the user switched) stay visible so they can be removed, but hold the send.
    const queuedAttachmentsBlockSend = !acceptsAttachments && attachments.length > 0
    // Only when no model fits the thread's confidentiality lock: otherwise
    // `resolveSessionModel` already swapped one in for the built-in.
    const noModelForThread = isBuiltInAgent(selectedAgent) && !matchesThreadConfidentiality(selectedModel, chatThread)
    const modelNeedsSetup = useModelNeedsSetup()
    const personalModelsAllowed = usePersonalModelsAllowed()
    const usableModelExists = useChatStore((state) =>
      state.models.some((model) => isModelReady(model) && matchesThreadConfidentiality(model, chatThread)),
    )
    // Held on an org model that went away, while others are there: the member chooses one.
    const heldOnGoneOrgModel = modelNeedsSetup && isOrgModelId(selectedModel.id) && usableModelExists
    // `useChatAutomation` holds back the unanswered last turn of a private chat
    // on a non-built-in agent. Say so, and hold a typed send too: it would carry
    // the private history to that agent unencrypted.
    const privateAutoRunBlocked = isPrivateAutoRunBlocked({
      chatThread,
      agent: selectedAgent,
      status,
      stopping,
      lastRole: messages.at(-1)?.role,
    })
    const builtInAgentName = useAppName()
    const builtInAgentEnabled = useBuiltInAgentIncluded()
    const sendBlocked =
      imageSupportBlocksSend ||
      queuedAttachmentsBlockSend ||
      noModelForThread ||
      modelNeedsSetup ||
      privateAutoRunBlocked
    // Latest-input ref so deferred callers (e.g. the `runSkill` microtask
    // below) read the current value at execution time rather than the value
    // captured when the callback was created. Without this, a draft restore
    // racing with the microtask could silently discard the user's text.
    const inputRef = useRef(input)
    inputRef.current = input
    /*
     * Composer text proposed from outside this subtree (a Mini App's
     * `ui/open-chat`). Delivered once and dropped.
     *
     * Merged into the draft rather than replacing it, and read through
     * `inputRef` so the merge sees what is in the composer at delivery time
     * rather than at the render that scheduled it. Replacing was the original
     * behaviour and it silently ate whatever the user had typed when an app
     * decided to propose something.
     */
    useConsumePendingPrompt(chatThreadId, (prompt) =>
      setInput(mergeIntoDraft(foldPendingSigils(inputRef.current), prompt)),
    )
    const formRef = useRef<HTMLFormElement>(null)
    // Discovered lazily — the form ref is set after the first render, and we
    // need a stable ref to pass to `useSlashCommand` so it can focus / set
    // selection after inserting a token. Keeping a single ref (rather than
    // one for the form and one for the textarea) avoids two cached pointers
    // to the same node drifting out of sync.
    const textareaRef = useRef<HTMLTextAreaElement | null>(null)
    const preloadedAgentType = useRef<typeof selectedAgent.type | null>(null)

    const preloadSendDependencies = useCallback(() => {
      if (preloadedAgentType.current === selectedAgent.type) {
        return
      }
      const firstInput = preloadedAgentType.current === null
      preloadedAgentType.current = selectedAgent.type
      preloadAgentConnection(selectedAgent.type)
      if (firstInput) {
        preloadChatMessageList()
      }
    }, [selectedAgent.type])

    const getTextarea = (): HTMLTextAreaElement | null => {
      textareaRef.current = formRef.current?.querySelector('textarea') ?? null
      return textareaRef.current
    }

    textareaRef.current = getTextarea()

    // Eagerly connect the agent + warm its ACP session so the agent commands
    // are populated before the user's first message (not just after a send).
    useWarmAcpCommands({ id: chatThreadId, selectedAgent, chatThread })

    const {
      setCursorPos,
      popupItems,
      popupOpen,
      highlightedIdx,
      setHighlightedIdx,
      selectItem: selectItemFromPopup,
      handleKeyDown: handleSlashKeyDown,
      handleChange: handleSlashChange,
      handleSelect: handleSlashSelect,
    } = useSlashCommand({
      value: input,
      setValue: setInput,
      inputRef: textareaRef,
      library: offeredLibrary,
      isEnabled: isValidSkillSlug,
      agentCommands,
      enabled: !minimalMode,
      orgSkillIds,
    })

    const addSkillChip = useCallback(
      (skillOrSlug: Skill | string) => {
        // Read the latest input from a ref so deferred callers (e.g. the
        // `runSkill` microtask) don't operate on a stale closure value.
        // Insert the display title, not the slug — the user only ever sees
        // titles in chat; send-time normalization restores the slug.
        // `tokenForSkill` falls back to the slug for ambiguous display names
        // so the token stays resolvable at send time.
        const skill = typeof skillOrSlug === 'string' ? skillBySlug.get(skillOrSlug) : skillOrSlug
        const fallbackSlug = typeof skillOrSlug === 'string' ? skillOrSlug : skillOrSlug.name
        const next = appendSlashToken(
          foldPendingSigils(inputRef.current),
          skill ? tokenForSkill(skill, displayNameToSlug) : fallbackSlug,
        )
        // Update value AND cursor in the same commit. Otherwise the re-render
        // between `setInput` and the rAF runs with a stale `cursorPos` that
        // may still point inside a `/slug` token, briefly flashing the slash
        // popup open — same fix as `selectSkill` in `use-slash-command.ts`.
        setInput(next)
        setCursorPos(next.length)
        requestAnimationFrame(() => {
          const ta = getTextarea()
          ta?.focus()
          ta?.setSelectionRange(next.length, next.length)
        })
      },
      [setInput, setCursorPos, skillBySlug, displayNameToSlug],
    )

    const insertInstructionText = useCallback(
      (text: string) => {
        // Read the draft and caret now, not at the render that made this callback: an Office manual loads before the
        // chip calls it, and the user may type meanwhile.
        const ta = getTextarea()
        const current = foldPendingSigils(inputRef.current)
        const start = ta?.selectionStart ?? current.length
        const end = ta?.selectionEnd ?? current.length
        const needsSpace = start > 0 && current[start - 1] !== ' '
        const insert = needsSpace ? ` ${text}` : text
        const next = current.slice(0, start) + insert + current.slice(end)
        const pos = start + insert.length
        // Update value AND cursor in the same commit. Otherwise the re-render
        // between `setInput` and the rAF runs with a stale `cursorPos` that
        // may still point inside a `/slug` token, briefly flashing the slash
        // popup open — same fix as `addSkillChip` above and `selectSkill`
        // in `use-slash-command.ts`.
        setInput(next)
        setCursorPos(pos)
        requestAnimationFrame(() => {
          const focused = getTextarea()
          focused?.focus()
          focused?.setSelectionRange(pos, pos)
        })
      },
      [setInput, setCursorPos],
    )

    // Run-in-chat router-state nav (Skills v1 §5). Same consume-once shape as
    // `useConsumeNavState` (which skills-view uses) — kept inline here only
    // because this component's router hooks are injectable for tests. Read
    // once during render and clear the state via `navigate(replace)` so
    // back/forward doesn't re-trigger; the ref guard keeps StrictMode's
    // double-render from inserting the token twice.
    // A sealed agent takes no skill, so its request is consumed and dropped: kept, it would insert
    // the chip later, once the member switches to another agent.
    const consumedRunSkillRef = useRef<string | null>(null)
    const runSkill = minimalMode ? undefined : (location.state as { runSkill?: string } | null)?.runSkill
    if (!runSkill) {
      consumedRunSkillRef.current = null
    } else if (consumedRunSkillRef.current !== runSkill) {
      consumedRunSkillRef.current = runSkill
      // Defer setState until after render to avoid setState-in-render warnings.
      queueMicrotask(() => {
        navigate(location.pathname, { replace: true, state: {} })
        if (isSealedAgent) {
          return
        }
        addSkillChip(runSkill)
        const resolved = skillBySlug.get(runSkill)
        if (resolved) {
          trackSkillEvent('skill_used', { via: 'settings-nav' })
        }
      })
    }

    // Composer-focus request from the "New chat" entry points
    // (`useCreateNewChat`), in the same consume-once router-state shape as
    // `runSkill` above. It exists because mount-time `autoFocus` can't serve
    // that tap: starting a chat from `/chats/new` reuses this composer, so
    // there is no mount to focus on, and starting one from the mobile drawer
    // focuses while the drawer still owns focus. Deferring a frame lets this
    // focus win over the drawer's own focus management — the same reason
    // `useAutofocusOnMount` defers — and programmatic focus raises the
    // keyboard in the native apps (the WKContentView swizzle in main.mm).
    const focusRequested = (location.state as { focusComposer?: boolean } | null)?.focusComposer === true
    useEffect(() => {
      if (!focusRequested) {
        return
      }
      const frame = requestAnimationFrame(() => {
        // Queried from the form rather than read off `textareaRef`: that ref
        // is filled during render, and the mount render runs before the form
        // ref itself is set.
        const textarea = formRef.current?.querySelector('textarea') ?? null
        textarea?.focus()
        collapseTextSelectionToEnd(textarea)
        // Consume the request so a back/forward navigation can't re-raise the
        // keyboard over a chat the user came to read.
        navigate(`${location.pathname}${location.search}`, { replace: true, state: {} })
      })
      return () => cancelAnimationFrame(frame)
    }, [focusRequested, navigate, location.pathname, location.search])

    // The enabled skills a `/slug` can resolve to. The overflow estimate below
    // and the send-time resolver in `ai/fetch.ts` resolve tokens through the
    // same helper (`resolveSkillTokenSkills`), so a future change to
    // resolution semantics moves both surfaces together.
    const enabledSkills = useMemo(
      () => offeredLibrary.filter((skill) => isEnabled(skill.id)),
      [offeredLibrary, isEnabled],
    )

    // Estimate the token cost of resolved skill instructions and pending
    // quote passages so the overflow modal fires correctly when /name tokens
    // or large quoted selections push the send past the model's context window
    // — Skills v1 Open Q #5. Quotes are injected into the send (as `> …`
    // blockquotes) but aren't part of `currentInput`, so they'd otherwise be
    // invisible to the estimate.
    // Display tokens (`/Daily Brief`) become slugs (`/daily-brief`) here — the
    // model, the stored message, and the token estimate only ever see slugs.
    // One memo feeds both the estimate and the send so they agree by
    // construction.
    const normalizedInput = useMemo(
      () => (minimalMode ? foldPendingSigils(input) : normalizeSkillTokensToSlugs(input, displayNameToSlug)),
      [minimalMode, input, displayNameToSlug],
    )

    const additionalInputTokens = useMemo(() => {
      // The resolver (shared with the send path in ai/fetch.ts) only speaks slugs.
      // Sized by length, so an Office manual is measured without loading it.
      let total = 0
      for (const skill of resolveSkillTokenSkills(normalizedInput, enabledSkills)) {
        total += estimateTokensForLength(skillInstructionLength(skill))
      }
      for (const quote of quotes) {
        total += estimateTokensForText(quote.data.text)
      }
      return total
    }, [normalizedInput, enabledSkills, quotes])

    const builtInContext = useContextTracking({
      model: selectedModel,
      chatThreadId,
      currentInput: normalizedInput,
      additionalInputTokens,
      onOverflow: () => handleShowOverflowModal(selectedModel, normalizedInput.trim().length, messages.length + 1),
    })

    const acpSessionId =
      acpSession?.sessionId ?? (chatThread?.agentId === selectedAgent.id ? chatThread.acpSessionId : undefined)
    const savedAcpUsage = acpSessionId
      ? messages.findLast(
          (message) =>
            message.metadata?.acpContextUsage?.sessionId === acpSessionId &&
            message.metadata.acpContextUsage.agentId === selectedAgent.id,
        )?.metadata?.acpContextUsage
      : undefined
    const acpUsage = acpSession?.usage ?? savedAcpUsage
    const usedTokens = builtIn ? builtInContext.usedTokens : (acpUsage?.used ?? null)
    const maxTokens = builtIn ? builtInContext.maxTokens : (acpUsage?.size ?? null)
    const isContextKnown = builtIn ? builtInContext.isContextKnown : acpUsage !== undefined

    // Store dropped/picked PDFs locally (IndexedDB) and add reference-only
    // attachments. Bytes never enter a message part — only the localFileId ref.
    const addFiles = useCallback(
      async (files: (File | PathFile)[]) => {
        setAttachError(null)
        // `count` tracks the running total as we add through the loop, since
        // `setAttachments` won't have flushed mid-iteration.
        let count = attachments.length
        for (const file of files) {
          if (count >= maxAttachmentCount) {
            setAttachError(t`You can attach up to ${maxAttachmentCount} files.`)
            break
          }
          if (!isAcceptedAttachment(file)) {
            const filename = file.name
            setAttachError(t`"${filename}" isn't a supported file type.`)
            continue
          }
          // A file that arrives by path is read into memory, so files are read one at a time and only under the cap.
          // A file over the cap is refused unread, so it is never shrunk. If Linux users need it, photos and PDFs over
          // the cap could be read anyway.
          const loaded = file instanceof File || file.size > maxAttachmentBytes ? file : await file.read()
          if (!loaded) {
            const filename = file.name
            setAttachError(t`Couldn't read "${filename}".`)
            continue
          }
          // Shrink large images/PDFs before the cap check, so a compressible
          // photo over the limit can slip under it instead of being rejected
          // (THU-671). Falls back to the original when it can't help.
          const prepared = loaded instanceof File ? await maybeCompressAttachment(loaded) : loaded
          if (!(prepared instanceof File) || prepared.size > maxAttachmentBytes) {
            const maxMegabytes = maxAttachmentBytes / 1024 / 1024
            const filename = prepared.name
            setAttachError(t`"${filename}" is too large (max ${maxMegabytes}MB).`)
            continue
          }
          const localFileId = crypto.randomUUID()
          try {
            await putAttachment({
              id: localFileId,
              filename: prepared.name,
              mimeType: attachmentMimeType(prepared),
              size: prepared.size,
              createdAt: Date.now(),
              blob: prepared,
            })
          } catch (error) {
            // IndexedDB can reject when its storage quota is exceeded or it's
            // unavailable. Surface it instead of letting the `void`-called
            // promise reject silently — otherwise no chip appears and no banner
            // shows. Stop here: subsequent writes would hit the same failure.
            console.error('Failed to store attachment locally:', error)
            const filename = prepared.name
            setAttachError(t`Couldn't attach "${filename}" — your browser's storage is full or unavailable.`)
            break
          }
          setAttachments((prev) => [
            ...prev,
            { localFileId, filename: prepared.name, mimeType: attachmentMimeType(prepared) },
          ])
          count++
        }
      },
      [attachments.length, t],
    )

    const pasteCopiedFiles = useCallback(
      async (field: HTMLTextAreaElement, text: string) => {
        // The paste is already prevented, so a clipboard that cannot be read falls back to pasting the text.
        const files = await copiedFilesOrNone(readCopiedFiles)
        if (files.length > 0) {
          await addFiles(files)
          return
        }
        // No file manager copy behind the `text/uri-list`: paste its text as the browser would have.
        // `insertText` types into whatever has focus, so text is dropped once focus has left the field.
        if (text && document.activeElement === field) {
          document.execCommand('insertText', false, text)
        }
      },
      [addFiles, readCopiedFiles],
    )

    // Intercept clipboard paste (Cmd/Ctrl+V) so copied files and pasted images
    // become attachments — the same path as drag-drop and the paperclip. Only
    // preventDefault when the clipboard actually carries files, so a normal text
    // paste falls through untouched.
    const handlePaste = useCallback(
      (e: ClipboardEvent<HTMLTextAreaElement>) => {
        // An agent that takes no attachments lets the paste fall through untouched.
        if (!acceptsAttachments) {
          return
        }
        const files = Array.from(e.clipboardData?.items ?? [])
          .filter((item) => item.kind === 'file')
          .map((item) => item.getAsFile())
          .filter((file): file is File => file != null)
        if (files.length > 0) {
          e.preventDefault()
          void addFiles(files.map(withClipboardFilename))
          return
        }
        // WebKitGTK shows a file manager copy only as `text/uri-list` and pastes
        // no text when that type is present, so the files come from the OS clipboard.
        if (readsFilesByPath() && e.clipboardData.types.includes('text/uri-list')) {
          e.preventDefault()
          // GTK reads text from `UTF8_STRING` and the like, never bare `text/plain`, so a link offered only that
          // way reads empty here; its `text/uri-list` still holds it.
          const text =
            e.clipboardData.getData('text/plain') ||
            httpLinks(e.clipboardData.getData('text/uri-list').split(/\r?\n/)).join('\n')
          void pasteCopiedFiles(e.currentTarget, text)
        }
      },
      [acceptsAttachments, addFiles, pasteCopiedFiles, readsFilesByPath],
    )

    // Listens for every agent: the native handler takes a dragged link from the page even where files are refused.
    useNativeFileDrop({
      zoneRef: dropZoneRef,
      enabled: readsFilesByPath(),
      onHoverChange: (hovering) => setIsDragging(hovering && acceptsAttachments),
      onDrop: async (paths, links) => {
        const field = getTextarea()
        if (field && links.length > 0) {
          field.focus()
          document.execCommand('insertText', false, links.join('\n'))
        }
        if (acceptsAttachments && paths.length > 0) {
          await addFiles(await filesAtPaths(paths))
        }
      },
    })

    const removeAttachment = useCallback((localFileId: string) => {
      setAttachments((prev) => prev.filter((a) => a.localFileId !== localFileId))
      deleteAttachment(localFileId).catch((error) => console.error('Failed to delete local attachment:', error))
    }, [])

    const handleSubmit = async () => {
      try {
        // Prevent submitting while a turn is in flight, or with no text, attachments, or quotes.
        const textToSend = normalizedInput.trim()
        if (isBusy || sendBlocked || (!textToSend && attachments.length === 0 && quotes.length === 0)) {
          return
        }

        if (builtIn && builtInContext.isOverflowing && !canCompact) {
          handleShowOverflowModal(selectedModel, textToSend.length, messages.length + 1)
          return
        }

        // Reference-only attachment parts — bytes stay in IndexedDB and are
        // hydrated per-agent at send time (see the file transports).
        const attachmentParts = attachments.map(buildAttachmentPart)
        // Quote parts render as blockquotes and hydrate to `> …` text for the model.
        const quoteParts = quotes.map((quote) => buildQuotePart(quote.data))

        // Clear input, draft, pending attachments, and quotes immediately for responsive UX
        clearDraft()
        setAttachments([])
        clearQuotes(chatThreadId)
        setAttachError(null)

        await sendMessage({
          parts: [
            ...quoteParts,
            ...(textToSend ? [{ type: 'text' as const, text: textToSend }] : []),
            ...attachmentParts,
          ],
        })
      } catch (error) {
        console.error('Error submitting message:', error)
        // Send failed — the chips were cleared optimistically but the blobs are
        // still in IndexedDB, so restore them rather than orphaning the bytes.
        setAttachments(attachments)
        setQuotes(
          chatThreadId,
          quotes.map((quote) => quote.data),
        )
      }
    }

    const handleNewChat = async () => {
      await navigate('/chats/new')
    }

    const handleShowOverflowModal = useCallback(
      (model: Model, length: number, prompt_number: number) => {
        setShowOverflowModal(true)
        trackEvent('chat_send_prompt_overflow', {
          model_id: model.id,
          model_name: model.model,
          provider: model.provider,
          length,
          prompt_number,
        })
      },
      [trackEvent],
    )

    useImperativeHandle(ref, () => ({
      focus: () => {
        const textareaElement = formRef.current?.querySelector('textarea')
        textareaElement?.focus()

        const textLength = textareaElement?.value.length ?? 0
        textareaElement?.setSelectionRange(textLength, textLength)
      },
      setInput,
    }))

    const voice = useVoiceSession()

    const footerStartElements = (
      <>
        <ChatAddMenu
          onUploadFile={acceptsAttachments ? () => fileInputRef.current?.click() : undefined}
          onOpenConnections={minimalMode ? undefined : () => navigate('/settings/connections')}
        />
        {isConnecting ? (
          <div
            role="status"
            aria-live="polite"
            className="flex min-w-0 items-center gap-2 px-3 h-[var(--touch-height-sm)] text-muted-foreground text-[length:var(--font-size-body)]"
          >
            <Loader2 className="size-[var(--icon-size-default)] shrink-0 animate-spin" />
            <span className="truncate">
              <Trans>Connecting to {agentName}…</Trans>
            </span>
          </div>
        ) : isConnectionError ? (
          <div
            role="alert"
            className="flex min-w-0 items-center gap-2 px-3 h-[var(--touch-height-sm)] text-destructive text-[length:var(--font-size-body)]"
          >
            <AlertCircle className="size-[var(--icon-size-default)] shrink-0" />
            <span className="truncate" title={i18n._(extractErrorDisplay(connectionError))}>
              <Trans>Failed to connect to {agentName}</Trans>
            </span>
          </div>
        ) : null}
        {(isContextKnown || (canCompact && (!builtIn || messages.length > 0)) || !!summaryView.onViewSummary) && (
          <ContextUsageIndicator
            key={`${chatThreadId}:${selectedAgent.id}`}
            usedTokens={usedTokens}
            maxTokens={maxTokens}
            onCompact={canCompact ? chatInstance.compactContext : undefined}
            supportsInstructions={builtIn || compactCommand?.inputHint !== undefined}
            busy={isActive}
            compacting={compacting}
            hasHistory={!builtIn || messages.some(hasAssistantContent)}
            onViewSummary={summaryView.onViewSummary}
          />
        )}
      </>
    )

    // The model picker sits in the footer's right cluster, next to the send
    // button; the connecting / connection-error status replaces it on the
    // left, so the right side only renders it in the healthy state.
    const footerEndElements = (
      <div className="flex min-w-0 items-center gap-0.5">
        {selectedAgent.type !== 'built-in' && <ChatAttestation />}
        {!isConnecting && !isConnectionError && (
          <EffortSelector
            key={`${chatThreadId}:${selectedAgent.id}`}
            modelPicker={
              selectedAgent.type === 'built-in'
                ? (onClose) => <ChatModelPicker embedded onClose={onClose} />
                : undefined
            }
          />
        )}
      </div>
    )

    const handleAddChipFromBar = useCallback(
      (skill: Skill) => {
        addSkillChip(skill)
        trackSkillEvent('skill_used', { via: 'chip' })
      },
      [addSkillChip],
    )

    // Backspace treats a display-title chip (`/Daily Brief`) as atomic: one
    // press removes the whole token instead of eating it a letter at a time.
    const handleTextareaKeyDown = useCallback(
      (e: Parameters<typeof handleSlashKeyDown>[0]) => {
        const ta = e.currentTarget
        const caretCollapsed = ta.selectionStart === ta.selectionEnd
        const skipTo = caretPastChipMarker(e, ta)
        if (skipTo !== null) {
          e.preventDefault()
          ta.setSelectionRange(skipTo, skipTo)
          setCursorPos(skipTo)
          return
        }
        if (isArrowAtBoundary(e.key, ta)) {
          // WKWebView inserts the arrow's private-use codepoint as text when the caret can't move.
          e.preventDefault()
          return
        }
        if (!minimalMode && e.key === 'Backspace' && !e.metaKey && !e.ctrlKey && !e.altKey && caretCollapsed) {
          const deletion = deleteSkillTokenAt(inputRef.current, ta.selectionStart, displayNameToSlug)
          if (deletion) {
            e.preventDefault()
            setInput(deletion.text)
            setCursorPos(deletion.caret)
            requestAnimationFrame(() => {
              const el = getTextarea()
              el?.focus()
              el?.setSelectionRange(deletion.caret, deletion.caret)
            })
            return
          }
        }
        handleSlashKeyDown(e)
      },
      [minimalMode, displayNameToSlug, setInput, setCursorPos, handleSlashKeyDown],
    )

    const handleSelectFromSlashPopup = useCallback(
      (item: Parameters<typeof selectItemFromPopup>[0]) => {
        selectItemFromPopup(item)
        // Telemetry is for the user's own skills; agent commands are external.
        if (item.kind === 'skill') {
          trackSkillEvent('skill_used', { via: 'slash' })
        }
      },
      [selectItemFromPopup],
    )

    if (!isAgentAvailable(selectedAgent)) {
      return (
        <div
          role="status"
          className="flex items-center justify-center px-4 py-3 text-muted-foreground text-[length:var(--font-size-sm)]"
        >
          <span>
            <Trans>This chat uses {agentName}, which is not available on this platform.</Trans>
          </span>
        </div>
      )
    }

    return (
      <>
        <div
          ref={dropZoneRef}
          className="relative flex w-full flex-col rounded-3xl"
          // Default is still prevented for an agent that takes no attachments,
          // so a dropped file is ignored rather than opened by the browser in
          // place of the app.
          onDragOver={(e) => {
            if (!e.dataTransfer.types.includes('Files')) {
              return
            }
            e.preventDefault()
            setIsDragging(acceptsAttachments)
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={(e) => {
            if (!e.dataTransfer.types.includes('Files')) {
              return
            }
            e.preventDefault()
            setIsDragging(false)
            if (acceptsAttachments) {
              void addFiles(Array.from(e.dataTransfer.files))
            }
          }}
        >
          {isDragging && (
            <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-3xl border-2 border-dashed border-ring bg-muted/80 backdrop-blur-sm">
              <span className="text-[length:var(--font-size-sm)] font-medium text-muted-foreground">
                <Trans>Drop file to attach</Trans>
              </span>
            </div>
          )}
          <input
            ref={fileInputRef}
            type="file"
            accept={attachmentAcceptAttr}
            multiple
            hidden
            onChange={(e) => {
              void addFiles(Array.from(e.target.files ?? []))
              e.target.value = ''
            }}
          />
          {/* Chips + error banner ride in an overlay anchored to the composer's TOP
              edge, so the composer is a fixed anchor: the overlay is out of flow
              (only `bottom` pinned → content-height, grows UPWARD), so the composer's
              box never reacts to the banner — it stays put in every state (empty,
              mid-chat, after a send). `pb-2` gives the chips their normal resting gap
              above the composer; when the banner grows in it pushes the chips up, and
              they slide back down on dismiss. pointer-events gated so the empty
              overlay area doesn't eat clicks behind it. */}
          <div className="pointer-events-none absolute inset-x-0 bottom-full flex flex-col">
            {/* Pinning is a new-chat affordance. Unmount its queries once the
                thread starts; the composer owns ongoing skill insertion. */}
            {messages.length === 0 && !isSealedAgent && (
              <div className="pointer-events-auto pb-2">
                <ChatSkillsBar
                  onAddToChat={handleAddChipFromBar}
                  onAddInstruction={insertInstructionText}
                  canInsertSkill={(skillId) => librarySkillIds.has(skillId)}
                />
              </div>
            )}
            <AnimatePresence initial={false}>
              {attachError && (
                <ComposerAlert key="attach-error" onDismiss={() => setAttachError(null)}>
                  {attachError}
                </ComposerAlert>
              )}
              {queuedAttachmentsBlockSend && (
                <ComposerAlert key="attachments-unsupported">
                  <Trans>{agentName} can&apos;t take attachments. Remove the attached files to send.</Trans>
                </ComposerAlert>
              )}
              {heldOnGoneOrgModel && (
                <ComposerAlert key="org-model-gone" tone="info">
                  <Trans>This model is no longer available. Choose another model to continue.</Trans>
                </ComposerAlert>
              )}
              {modelNeedsSetup && !personalModelsAllowed && !usableModelExists && (
                <ComposerAlert key="model-needs-admin" tone="info">
                  <Trans>Your organization hasn&apos;t given you a model yet. Ask your administrator.</Trans>
                </ComposerAlert>
              )}
              {modelNeedsSetup && personalModelsAllowed && !heldOnGoneOrgModel && (
                <ComposerAlert key="model-needs-setup" tone="info">
                  <Trans>
                    <button
                      type="button"
                      className="cursor-pointer underline underline-offset-2"
                      onClick={() => navigate('/settings/connections')}
                    >
                      Connect a model provider
                    </button>{' '}
                    or{' '}
                    <button
                      type="button"
                      className="cursor-pointer underline underline-offset-2"
                      onClick={() => openCreateItem({ kind: 'model' })}
                    >
                      add a model
                    </button>{' '}
                    to enable chat.
                  </Trans>
                </ComposerAlert>
              )}
              {noModelForThread && (
                <ComposerAlert key="no-model-for-thread">
                  <Trans>None of your models can be used in this chat. Choose another agent to send.</Trans>
                </ComposerAlert>
              )}
              {privateAutoRunBlocked && (
                <ComposerAlert key="private-auto-run-blocked">
                  {builtInAgentEnabled ? (
                    <Trans>
                      This private chat won&apos;t run on {agentName}. Switch to {builtInAgentName} to run it.
                    </Trans>
                  ) : (
                    <Trans>This private chat won&apos;t run on {agentName}.</Trans>
                  )}
                </ComposerAlert>
              )}
              {imageSupport.notice && (
                <ImageSupportNotice
                  key="image-support"
                  status={imageSupport.notice}
                  modelName={modelName}
                  onTryAnyway={imageSupport.tryAnyway}
                />
              )}
            </AnimatePresence>
          </div>
          <PromptInput
            ref={formRef}
            headerSlot={
              attachments.length > 0 || quotes.length > 0 ? (
                <div className="flex flex-col gap-2 pb-2">
                  {quotes.length > 0 && (
                    <div className="flex flex-col gap-1.5">
                      {quotes.map((quote) => (
                        <QuoteChip
                          key={quote.id}
                          text={quote.data.text}
                          onRemove={() => removeQuote(chatThreadId, quote.id)}
                        />
                      ))}
                    </div>
                  )}
                  {attachments.length > 0 && (
                    <div className="flex flex-wrap items-start gap-2">
                      {attachments.map((attachment) => (
                        <FileCard
                          key={attachment.localFileId}
                          localFileId={attachment.localFileId}
                          filename={attachment.filename}
                          mimeType={attachment.mimeType}
                          onRemove={() => removeAttachment(attachment.localFileId)}
                        />
                      ))}
                    </div>
                  )}
                </div>
              ) : undefined
            }
            value={input}
            onChange={(value: string) => {
              if (value.length > 0) {
                preloadSendDependencies()
              }
              handleSlashChange(value, getTextarea()?.selectionStart ?? value.length)
            }}
            placeholder={t`Ask me anything…`}
            showSubmitButton
            onSubmit={handleSubmit}
            // Allow sending an attachment even with no typed text (matches the Enter behavior).
            canSubmit={!sendBlocked && (input.trim().length > 0 || attachments.length > 0 || quotes.length > 0)}
            isLoading={isBusy || isConnecting}
            isStreaming={isBusy}
            isStopping={isStopping}
            onStop={stop}
            // Desktop always autofocuses. The native mobile app autofocuses on a
            // fresh chat (opening the app should land ready to type, keyboard up —
            // programmatic focus raises the iOS keyboard via the main.mm swizzle)
            // but not on existing chats, where popping the keyboard over the
            // history the user came to read would be hostile. Mobile web keeps no
            // autofocus: browsers won't show the keyboard for it anyway.
            autoFocus={!modelNeedsSetup && (!isMobile || (isPlatformMobile() && isNewChat))}
            submitOnEnter={!isBusy && !shouldInsertNewlineOnEnter}
            // Voice mode covers the composer with an overlay; make the underlying
            // input non-interactive so Tab/Enter can't reach the hidden textarea.
            inert={voice.active}
            className="composer-surface relative z-10 flex flex-col w-full gap-0 rounded-3xl border border-transparent focus-within:border-border p-2 shadow-glow dark:shadow-none transition-colors"
            footerStartElements={footerStartElements}
            footerEndElements={footerEndElements}
            // Empty + idle composer shows the voice-mode trigger in the send slot (swaps back to Send
            // once there's input); withheld in minimal mode and until config settles.
            emptyStateAction={
              minimalMode || !configSettled ? undefined : (
                <VoiceModeButton onStart={voice.start} disabled={privateAutoRunBlocked} />
              )
            }
            // No overlay in minimal mode or for a sealed agent: its presence makes the textarea text transparent.
            renderOverlay={
              minimalMode || isSealedAgent
                ? undefined
                : (value) =>
                    renderHighlightedSkillTokens(value, classifySkill, {
                      displayNameToSlug,
                      onCreateSkill: openCreateSkill,
                    })
            }
            popoverSlot={
              popupOpen ? (
                <SlashPopup
                  items={popupItems}
                  agentName={selectedAgent.name}
                  highlightedIdx={highlightedIdx}
                  onSelect={handleSelectFromSlashPopup}
                  onHover={setHighlightedIdx}
                />
              ) : null
            }
            onTextareaKeyDown={handleTextareaKeyDown}
            onTextareaSelect={(e) => handleSlashSelect(e.currentTarget.selectionStart, e.currentTarget.selectionEnd)}
            onTextareaPaste={handlePaste}
          />
          {/* Voice mode morphs the composer in-place: the overlay covers the
              PromptInput box while a session is active. */}
          <AnimatePresence>
            {voice.active && (
              <VoiceModeComposer
                state={voice.state}
                error={voice.error}
                levelRef={voice.levelRef}
                outputLevelRef={voice.outputLevelRef}
                onClose={voice.stop}
              />
            )}
          </AnimatePresence>
        </div>
        <ContextOverflowModal
          isOpen={showOverflowModal}
          onClose={() => setShowOverflowModal(false)}
          maxTokens={maxTokens ?? undefined}
          onNewChat={handleNewChat}
        />
      </>
    )
  },
)

ChatPromptInputComponent.displayName = 'ChatPromptInput'

// The composer owns its draft and throttled chat subscription. Parent scroll
// updates must not force it (and its menus) to render between those updates.
export const ChatPromptInput = memo(ChatPromptInputComponent)
