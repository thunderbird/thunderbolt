/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Guest-side client for the Thunderbolt Mini App bridge.
 *
 * A Mini App is an ordinary web app that Thunderbolt embeds in an iframe. This
 * package is what it uses to talk back: publish context the chat can read,
 * serve the WebMCP tools the app registers, and let the user point at an
 * element.
 *
 * This lived as four copied files inside each sample app, which is how two
 * copies came to differ by 400 lines while staying semantically identical.
 * One copy now.
 */

export {
  connect,
  defaultHostOrigin,
  isEmbedded,
  readTokenClaims,
  type AuthToken,
  type ConnectOptions,
  type Connection,
  type DownloadableFile,
  type HostContext,
  type MiniAppContext,
  type Platform,
  type Theme,
  type TokenClaims,
} from './bridge'
export {
  createWebMcpShim,
  exposedToHost,
  installWebMcp,
  nativeWebMcp,
  ToolEvent,
  type ModelContext,
  type NaturalLanguageProperties,
  type Tool,
  type ToolAnnotations,
  type ToolExecuteCallbackOptions,
  type ToolManager,
  type ToolManagerRegisterToolOptions,
  type ToolManagerTool,
  type WebMcp,
} from './webmcp'
export { maxHostToolNameLength, maxHostToolSchemaChars } from './wire-tools'
export { useRegisterTool } from './use-register-tool'
export { useThunderbolt, type ThunderboltState } from './use-thunderbolt'
export { elementAtPoint, type HighlightedElement, type Rect, type SelectionItem } from './selection-hit-test'
