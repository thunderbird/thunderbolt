/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Devices
export {
  bridgeDeviceId,
  cliDeviceIdPrefix,
  maxActiveDevicesPerUser,
  maxDeviceIdLength,
  withUserDeviceRegistrationLock,
  isCliDeviceId,
  isPendingRegularAppDevice,
  isTrustedAppDevice,
  isUnenrolledCliDevice,
  getDeviceById,
  touchDevice,
  upsertCliDevice,
  resetCliEnrolment,
  revokeDevice,
  requireMigrationSiblingApproval,
  denyDevice,
  markDeviceTrusted,
  registerDevice,
  registerBridgeDevice,
  deleteRevokedBridgeDevice,
  setDeviceNodeId,
  getTrustedNodeIds,
  listEnvelopeCapableDeviceIds,
  listEnvelopeCapableDevices,
  listDevicesAwaitingLockout,
  countActiveDevices,
} from './devices'

// Device approval sessions (short-code approval relay)
export {
  upsertApprovalSession,
  getApprovalSession,
  setApprovalChallenge,
  setApprovalReveal,
} from './device-approval-sessions'

// Users
export { getUserById, getUserByEmail, deleteUser, deleteIdleAnonymousUsers, markUserNotNew } from './users'

// Sessions
export {
  getActivePersistedSession,
  linkSessionToDevice,
  revokeDeviceSessions,
  revokeOtherDeviceSessions,
} from './sessions'

// Waitlist
export { getWaitlistByEmail, createWaitlistEntry, approveWaitlistEntry, reopenWaitlistEntry } from './waitlist'

// PowerSync
export { applyOperation } from './powersync'

export {
  createDebugTranscript,
  findDebugTranscriptClientByKeyHash,
  upsertSelfDebugTranscriptClient,
} from './debug-transcripts'

// OTP Challenge (session binding)
export {
  getOrCreateOtpChallenge,
  validateOtpChallenge,
  consumeOtpChallenge,
  deletePersistedSignInOtp,
} from './otp-challenge'

// Captcha replay protection
export { redeemCaptchaChallenge, deleteExpiredCaptchaChallenges } from './captcha'

// Encryption
export {
  getEnvelopeByDeviceId,
  hasEnvelopesForUser,
  upsertEnvelope,
  deleteEnvelope,
  getOrgEnvelope,
  upsertOrgEnvelope,
  getEncryptionMetadata,
  insertEncryptionMetadataIfNotExists,
  replaceEncryptionMetadata,
  flipSchemeToV2,
  bumpKeyVersion,
  setPrimaryKeyId,
  getWrappedKey,
  listWrappedKeys,
  insertWrappedKey,
  updateWrappedKey,
  issueChallengeNonce,
  consumeChallengeNonce,
  deleteEnvelopesOfRevokedDevices,
  deleteExpiredOrConsumedNonces,
} from './encryption'
export type { PasskeySlot } from './encryption'

// Passkeys
export { userHasPasskey, passkeyHoldsSyncSlot, isUserPasskeyCredential } from './passkeys'
