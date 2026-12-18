/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createMockToolSet, createSimulatedFetch, parseEnhancedSseFile, parseSseLog } from '@/ai/streaming/util'
import { AssistantMessage } from '@/components/chat/assistant-message'
import { Button } from '@/components/ui/button'
import { PageHeader } from '@/components/ui/page-header'
import {
  SettingRow,
  SettingsGroup,
  SettingsPageShell,
  SettingsSection,
  SettingsSections,
  settingsRowBoxClass,
  settingsRowDescriptionClass,
} from '@/components/settings/settings-list'
import { cn } from '@/lib/utils'
import { Combobox } from '@/components/ui/combobox'
import { Textarea } from '@/components/ui/textarea'
import { useSettings } from '@/hooks/use-settings'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { useChat } from '@ai-sdk/react'
import { DefaultChatTransport, stepCountIs, streamText, wrapLanguageModel } from 'ai'
import { Play, RotateCcw, Square } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import { v7 as uuidv7 } from 'uuid'

import { extractReasoningMiddleware } from 'ai'
import THINK_TAGS_SSE_CONTENT from '../ai/streaming/sse-logs/001-think-tags.sse?raw'
import REASONING_PROPERTY_SSE_CONTENT from '../ai/streaming/sse-logs/002-reasoning-property.sse?raw'
import MALFORMED_TOOL_CALL_THINK_SSE_CONTENT from '../ai/streaming/sse-logs/003-malformed-tool-call-think.sse?raw'
import TOOL_CALL_SSE_CONTENT from '../ai/streaming/sse-logs/004-tool-call.sse?raw'
import START_WITH_REASONING_SSE_CONTENT from '../ai/streaming/sse-logs/005-start-with-reasoning.sse?raw'

// Map of SSE log files to their content
const sseLogFiles = {
  'think-tags': THINK_TAGS_SSE_CONTENT,
  'reasoning-property': REASONING_PROPERTY_SSE_CONTENT,
  'malformed-tool-call-think': MALFORMED_TOOL_CALL_THINK_SSE_CONTENT,
  'tool-call': TOOL_CALL_SSE_CONTENT,
  'start-with-reasoning': START_WITH_REASONING_SSE_CONTENT,
} as const

// Generate SSE logs array from file names with metadata
const sseLogs = Object.entries(sseLogFiles).map(([fileName, content]) => {
  const { metadata } = parseEnhancedSseFile(content)
  return {
    value: fileName,
    label: fileName.charAt(0).toUpperCase() + fileName.slice(1).replace('-', ' '),
    content,
    description: metadata.description,
    metadata,
  }
})

type SimulatorChatProps = {
  sseContent: string
  onStop: () => void
  stopRef: MutableRefObject<(() => void) | null>
}

const SimulatorChat = ({ sseContent, onStop, stopRef }: SimulatorChatProps) => {
  // Generate stable IDs only once when component mounts
  const [chatId] = useState(() => `simulation-${uuidv7()}`)

  // Parse the enhanced SSE file to get metadata and responses
  const { metadata, responses } = parseEnhancedSseFile(sseContent)

  // Use a ref to track call count reliably across AI SDK calls
  const callCountRef = useRef(0)

  // Create a custom fetch function that simulates multi-turn responses
  const customFetch = useCallback(
    Object.assign(
      async (_requestInfo: RequestInfo | URL, init?: RequestInit) => {
        if (!sseContent.trim()) {
          throw new Error('No SSE content')
        }

        // Track which response to use based on call count
        const currentCallCount = callCountRef.current
        callCountRef.current += 1

        // Use the response corresponding to the call count, or last response if we exceed
        const responseIndex = Math.min(currentCallCount, responses.length - 1)
        const currentResponse = responses[responseIndex]

        console.log(
          `[Simulator] Call #${currentCallCount + 1}, using response ${responseIndex + 1}/${responses.length}`,
        )

        // Create a mock fetch that returns the current SSE response
        const chunks = parseSseLog(currentResponse)
        const simulatedFetch = createSimulatedFetch(chunks, {
          initialDelayInMs: metadata.initial_delay_ms || 200,
          chunkDelayInMs: metadata.chunk_delay_ms || 20,
        })

        // Simulate the real AI fetch by creating a streamText result
        const provider = createOpenAICompatible({
          name: 'test-provider',
          baseURL: 'http://localhost:8000',
          fetch: simulatedFetch,
        })

        const baseModel = provider('test-model')
        const wrappedModel = wrapLanguageModel({
          model: baseModel,
          middleware: [
            extractReasoningMiddleware({
              tagName: 'think',
              startWithReasoning: metadata.start_with_reasoning ?? false,
            }),
          ],
        })

        const result = streamText({
          model: wrappedModel,
          prompt: 'Simulated prompt',
          abortSignal: init?.signal || undefined,
          onChunk: (chunk) => {
            console.log('[Simulator] onChunk', chunk)
          },
          onError: (error) => {
            console.error('[Simulator] streamText error:', error)
          },
          onFinish: (message) => {
            console.log('[Simulator] onFinish', message)
          },
          onStepFinish: (step) => {
            console.log('[Simulator] onStepFinish - Step completed:', step)
            console.log('[Simulator] onStepFinish - Tool calls:', step.toolCalls)
            console.log('[Simulator] onStepFinish - Tool results:', step.toolResults)
          },
          stopWhen: stepCountIs(20),
          tools: createMockToolSet(),
        })

        // Return the UI message stream response like the real API does
        return result.toUIMessageStreamResponse({
          sendReasoning: true,
          messageMetadata: () => ({ modelId: 'simulator' }),
        })
      },
      {
        preconnect: () => Promise.resolve(false),
      },
    ),
    [sseContent, metadata, responses],
  )

  const chatHelpers = useChat({
    id: chatId,
    transport: new DefaultChatTransport({ fetch: customFetch }),
    generateId: uuidv7,
    onError: (error) => {
      console.error('Simulation error:', error)
    },
  })

  const { messages, status, stop } = chatHelpers
  const isLoading = status === 'streaming'

  // Auto-start simulation when component mounts
  useEffect(() => {
    // Reset call count for fresh simulation
    callCountRef.current = 0

    const startSimulation = async () => {
      await chatHelpers.sendMessage({
        role: 'user',
        parts: [{ type: 'text', text: '<prompt>' }],
      })
    }
    startSimulation()
  }, [])

  // Call onStop when simulation finishes naturally
  useEffect(() => {
    console.log('Status changed:', status, 'Messages:', messages.length, 'IsLoading:', isLoading)
    if ((status === 'ready' || status === 'error') && messages.length > 0 && !isLoading) {
      // Simulation has finished
      console.log('Simulation finished, calling onStop')
      onStop()
    }
  }, [status, messages.length, isLoading, onStop])

  // Call onStop when user stops manually
  const handleStop = () => {
    stop()
    onStop()
  }

  // Expose the stop function to parent via ref
  stopRef.current = handleStop

  const assistantMessages = messages.filter((msg) => msg.role === 'assistant')

  return (
    <>
      {messages.length > 0 && (
        <>
          <SettingsSection title="Output">
            <SettingsGroup>
              <div className={settingsRowBoxClass}>
                {assistantMessages.map((message) => (
                  <AssistantMessage
                    key={message.id}
                    message={message as any}
                    isStreaming={isLoading && messages[messages.length - 1]?.id === message.id}
                  />
                ))}
                {assistantMessages.length === 0 && (
                  <p className={settingsRowDescriptionClass}>No assistant response yet...</p>
                )}
              </div>
            </SettingsGroup>
          </SettingsSection>

          <SettingsSection title="Parsed message">
            <SettingsGroup>
              <pre className="max-h-[400px] min-h-[200px] overflow-y-auto whitespace-pre-wrap break-all px-5 py-4 font-mono text-xs">
                {JSON.stringify(assistantMessages, null, 2)}
              </pre>
            </SettingsGroup>
          </SettingsSection>
        </>
      )}
    </>
  )
}

const sseComboboxItems = sseLogs.map((log) => ({
  id: log.value,
  label: log.label,
}))

const SimulatorContent = () => {
  const { simulationSse } = useSettings({
    simulation_sse: '',
  })

  const selectedSse = simulationSse.value
  const setSelectedSse = (value: string) => simulationSse.setValue(value)

  const [sseContent, setSseContent] = useState(() => {
    const selectedLog = sseLogs.find((log) => log.value === selectedSse)
    return selectedLog?.content || ''
  })
  const [simulationKey, setSimulationKey] = useState<number | null>(null)
  const [isRunning, setIsRunning] = useState(false)
  const stopFunctionRef = useRef<(() => void) | null>(null)

  // Parse metadata from current SSE content
  const metadata = (() => {
    if (sseContent.trim()) {
      const { metadata, responses } = parseEnhancedSseFile(sseContent)
      return { ...metadata, responsesCount: responses.length }
    }
    return {}
  })()

  const startSimulation = () => {
    if (!sseContent.trim()) {
      return
    }
    // Create a new simulation key to force re-mount of SimulatorChat
    setSimulationKey(Date.now())
    setIsRunning(true)
  }

  const stopSimulation = () => {
    // Try to call the child's stop function first, then set state
    if (stopFunctionRef.current) {
      stopFunctionRef.current()
    }
    setIsRunning(false)
  }

  const onSimulationFinished = () => {
    // Called when simulation finishes naturally - just update button state
    setIsRunning(false)
  }

  const resetSimulation = () => {
    setSimulationKey(null)
    setIsRunning(false)
    setSseContent('')
    setSelectedSse('')
  }

  const handleSseSelection = (value: string) => {
    const selectedLog = sseLogs.find((log) => log.value === value)
    if (selectedLog) {
      setSelectedSse(value)
      setSseContent(selectedLog.content)
    }
  }

  return (
    <SettingsPageShell>
      <PageHeader title="Message Simulator" />
      <SettingsSections>
        <SettingsSection title="SSE log">
          <SettingsGroup>
            <SettingRow
              label="Scenario"
              description="Replay a recorded log, or paste your own below, through the real streamText pipeline."
              wide
            >
              <div className="w-full">
                <Combobox
                  items={sseComboboxItems}
                  value={selectedSse || undefined}
                  onValueChange={handleSseSelection}
                  placeholder="Select SSE log..."
                  searchPlaceholder="Search SSE logs..."
                  emptyMessage="No SSE log found."
                  disabled={isRunning}
                />
              </div>
            </SettingRow>

            {Object.keys(metadata).length > 0 && (
              <dl className={cn('grid grid-cols-[auto_1fr] content-center gap-x-6 gap-y-2', settingsRowBoxClass)}>
                {(metadata as any).description && (
                  <>
                    <dt className={settingsRowDescriptionClass}>Description</dt>
                    <dd className="text-sm">{(metadata as any).description}</dd>
                  </>
                )}
                {typeof (metadata as any).start_with_reasoning === 'boolean' && (
                  <>
                    <dt className={settingsRowDescriptionClass}>Starts with reasoning</dt>
                    <dd className="text-sm">{(metadata as any).start_with_reasoning ? 'Yes' : 'No'}</dd>
                  </>
                )}
                {typeof (metadata as any).responsesCount === 'number' && (
                  <>
                    <dt className={settingsRowDescriptionClass}>Steps</dt>
                    <dd className="text-sm">{(metadata as any).responsesCount}</dd>
                  </>
                )}
              </dl>
            )}

            <div className={cn('flex flex-col gap-3', settingsRowBoxClass)}>
              <Textarea
                placeholder="SSE content will be processed by the actual streamText function..."
                value={sseContent}
                onChange={(e) => setSseContent(e.target.value)}
                className="max-h-72 min-h-[200px] overflow-y-auto font-mono text-xs"
                aria-label="SSE log"
                disabled={isRunning}
              />
              <div className="flex justify-end gap-2">
                <Button onClick={resetSimulation} variant="outline" disabled={isRunning}>
                  <RotateCcw />
                  Clear
                </Button>
                <Button onClick={isRunning ? stopSimulation : startSimulation} disabled={!sseContent.trim()}>
                  {isRunning ? <Square /> : <Play />}
                  {isRunning ? 'Stop' : 'Run'}
                </Button>
              </div>
            </div>
          </SettingsGroup>
        </SettingsSection>

        {simulationKey && (
          <SimulatorChat
            key={simulationKey}
            sseContent={sseContent}
            onStop={onSimulationFinished}
            stopRef={stopFunctionRef}
          />
        )}
      </SettingsSections>
    </SettingsPageShell>
  )
}

export default function MessageSimulatorPage() {
  return <SimulatorContent />
}
