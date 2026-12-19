/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Models
export {
  createModel,
  deleteModel,
  getAllModels,
  getAvailableModels,
  getDefaultModelForThread,
  getModel,
  getModelQuery,
  getSelectedModel,
  getSelectedModelQuery,
  getSystemModel,
  resetModelToDefault,
  updateModel,
} from './models'

// Settings
export {
  createSetting,
  deleteSetting,
  getAllSettings,
  getSettings,
  getSettingsRecords,
  getThemeSetting,
  hasCurrentDefaultsVersions,
  hasSetting,
  resetSettingToDefault,
  updateSettings,
} from './settings'

// Chat Threads
export {
  createChatThread,
  deleteNonProjectChatThreads,
  deleteChatThread,
  getAllChatThreads,
  getChatThread,
  getChatThreadsPage,
  getContextSizeForThread,
  getOrCreateChatThread,
  isChatThreadDeleted,
  updateChatThread,
} from './chat-threads'

// Chat Messages
export {
  getChatMessages,
  getChatMessagesPage,
  getVisibleChatMessage,
  getLastMessage,
  saveMessagesWithContextUpdate,
  saveStreamingAssistantMessage,
  updateMessage,
} from './chat-messages'

// Tasks
export {
  createTask,
  deleteTask,
  deleteTasks,
  getAllTasks,
  getIncompleteTasks,
  getTasksPage,
  getIncompleteTasksCount,
  updateTask,
} from './tasks'

// MCP Servers
export {
  createMcpServer,
  createMcpServersWithCredentials,
  createMcpServerWithCredentials,
  deleteMcpServer,
  getAllMcpServers,
  getRemoteMcpServers,
  updateMcpServer,
  updateMcpServerEnabled,
  updateMcpServerWithCredentials,
  type McpServerWithCredential,
} from './mcp-servers'

// MCP Secrets (local-only credentials)
export {
  deleteMcpServerCredentials,
  getMcpServerCredentialRows,
  getMcpServerCredentials,
  parseMcpCredentialSummary,
  setMcpServerCredentials,
  type McpCredentialSummary,
} from './mcp-secrets'

// Prompts
export {
  createAutomation,
  deleteAutomation,
  getAutomationsPage,
  getAllPrompts,
  getTriggerPromptForThread,
  resetAutomationToDefault,
  runAutomation,
  updateAutomation,
} from './prompts'

// Triggers
export {
  createTrigger,
  deleteTriggersForPrompt,
  deleteTriggersForPrompts,
  getAllEnabledTriggers,
  getAllTriggersForPrompt,
} from './triggers'

// Model Profiles
export {
  createDefaultModelProfile,
  deleteModelProfileForModel,
  getModelProfile,
  resetModelProfileToDefault,
  upsertModelProfile,
} from './model-profiles'

// Devices
export { getAllDevices, getDevice, getPendingDevices, type Device } from './devices'

// Google (built-in MCP servers)
export {
  deleteGoogleMcpConnection,
  getGoogleMcpStatus,
  saveGoogleMcpConnection,
  setGoogleMcpEnabled,
} from './google-mcp'

// Integrations
export {
  deleteIntegrationCredentials,
  disconnectOAuthProvider,
  getIntegrationCredentials,
  getIntegrationStatus,
  saveIntegrationCredentials,
  setIntegrationEnabled,
  updateIntegrationCredentials,
} from './integrations'

// Skills
export {
  createSkill,
  getAllSkills,
  getPinnedSkills,
  getSkill,
  getSkillByName,
  getSkillsByIds,
  maxPinnedSkills,
  nextPinOrder,
  PinLimitExceededError,
  reorderPins,
  setEnabled as setSkillEnabled,
  setPinned as setSkillPinned,
  SkillNameInvalidError,
  SkillNameTakenError,
  slugifySkillName,
  softDeleteSkill,
  updateSkill,
  validateSkillName,
  type CreateSkillInput,
  type UpdateSkillInput,
} from './skills'

// Agents (ACP)
export {
  composeAllAgents,
  createAgent,
  deleteAgent,
  getAgentSecrets,
  getAllAgents,
  getAllSystemAgents,
  setAgentSecrets,
  updateAgent,
  useAgents,
  useAllAgents,
  useSystemAgents,
  type AgentSecrets,
  type CreateAgentInput,
  type UpdateAgentPatch,
} from './agents'
export { builtInAgent } from '../defaults/agents'
export { refreshSystemAgents, type RefreshSystemAgentsResult } from '../db/seeding/seed-agents'

// Export (user-data backup)
export { exportFormat, exportSchemaVersion, exportUserData, type UserDataExport } from './export'
export { exportedTableNames } from './table-specs'

// Import (restore exported data)
export {
  ImportFormatError,
  importUserData,
  summarizeExportEnvelope,
  type ExportSummary,
  type ImportResult,
} from './import'
