/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Voice-mode signal + self-context (THU-683).
 *
 * Voice turns reuse the normal chat send path, so the prompt builder can't tell a
 * spoken turn from a typed one. This module carries a process-wide "voice active"
 * flag that `aiFetchStreamingResponse` reads to inject {@link voiceModeSystemNote}
 * as a system message *only* during voice — giving the model the self-knowledge it
 * needs (it's speaking aloud, its voice is fixed, keep replies brief) without
 * cluttering text chats.
 *
 * Known limitation (intentional): the flag is tab-global, and `aiFetchStreamingResponse`
 * is the shared send path for *all* AI calls. So a non-voice call that happens to
 * fire during a live voice session — e.g. title generation — would also get the
 * note. In practice the composer is inert during voice so interactive overlap is
 * rare and the impact is cosmetic, so we keep the singleton for now. If that ever
 * matters, the fix is to scope it per-request: thread a `voiceMode` flag on the
 * voice send (`chat.sendMessage(..., { body: { voiceMode: true } })`) through to
 * the prompt builder instead of reading a global.
 */
let voiceModeActive = false

export const setVoiceModeActive = (active: boolean): void => {
  voiceModeActive = active
}

export const isVoiceModeActive = (): boolean => voiceModeActive

/**
 * System message injected on voice turns only. Kept tight (it's added every voice
 * turn) and focused on what the model gets wrong without it: it otherwise follows
 * the text chat's Markdown style and reads out whole lists and research
 * summaries, and with no voice context it web-searches its own identity instead
 * of just answering. The punctuation rule is for the TTS: expressive models
 * (Voxtral) read emotion from the text, so an exclamation mark comes out louder
 * and faster than the sentences around it.
 */
export const voiceModeSystemNote =
  'You are in voice mode: the user is speaking to you and your replies are read aloud by text-to-speech. ' +
  "For these replies, the following rules override the Conversation Style section's length and formatting " +
  'guidance above. ' +
  'Talk the way people speak in conversation, not the way they write: answer first in one or two short ' +
  "sentences, then stop. If there's more worth saying, offer it in a few words instead of saying it all. " +
  'Never read out a list; name two or three items in one sentence and offer the rest. ' +
  'After using tools, give the takeaway, not a rundown of everything you found. ' +
  "If you couldn't make out what was said, briefly ask the user to repeat it. " +
  'Use plain spoken language with no markdown, bullet points, emojis, code, or URLs. ' +
  "The voice takes its tone from your punctuation, so write calmly: use the reply language's ordinary " +
  'sentence punctuation, with no exclamation marks or ALL CAPS. ' +
  'If asked about your voice or what you can do in voice mode, answer plainly from this context — do NOT ' +
  'search the web for your own identity or capabilities. Your speaking voice is fixed and cannot be changed ' +
  'during a conversation. The user can interrupt you at any time simply by speaking.'
