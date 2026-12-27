/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Fake Google for the QA stack, on one loopback origin that the app (VITE_GOOGLE_BASE_URL) and the backend
// (GOOGLE_BASE_URL) use for every Google host: the authorization server's metadata, the account chooser, the token
// endpoint, userinfo, and the Gmail, Calendar and Drive MCP servers, each at `/<product>mcp/mcp/v1` with its
// protected-resource metadata. The MCP servers expose the subset of Google's tools the QA journeys need, with Google's names and shapes.
// The account picked on the chooser is the scenario switch. Fixture times are UTC and computed per request.

import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'

export const fakeGoogleClientId = 'fake-google-client-id'
export const fakeGoogleClientSecret = 'fake-google-client-secret'

const scopeUrl = (name: string) => `https://www.googleapis.com/auth/${name}`
const gmailRead = scopeUrl('gmail.readonly')
const gmailModify = scopeUrl('gmail.modify')
const gmailCompose = scopeUrl('gmail.compose')
const calendarRead = scopeUrl('calendar.readonly')
const calendarEvents = scopeUrl('calendar.events')
const calendarListRead = scopeUrl('calendar.calendarlist.readonly')
const calendarFreeBusy = scopeUrl('calendar.events.freebusy')
const driveRead = scopeUrl('drive.readonly')
const driveFile = scopeUrl('drive.file')

type Account = { email: string; name: string }

// The local part of a failure account names its scenario: `revoked@` cannot refresh, `big@` has 1,200 emails.
const accounts: Account[] = [
  { email: 'jonas@gmail.test', name: 'Jonas Weber' },
  { email: 'camille@gmail.test', name: 'Camille Laurent' },
  ...['expired', 'revoked', 'no-calendar-api', 'no-calendar-scope', 'empty', 'big'].map((name) => ({
    email: `${name}@gmail.test`,
    name,
  })),
]
const scenario = (account: Account) => account.email.split('@')[0]

const hour = 3_600_000
const day = 24 * hour

type FakeEvent = { summary: string; start: number; end: number; allDay?: boolean }
type FakeMessage = { id: string; from: string; subject: string; body: string; date: number; labels: string[] }

const event = (summary: string, start: number, hours: number, allDay?: boolean): FakeEvent => ({
  summary,
  start,
  end: start + hours * hour,
  allDay,
})
const noEvents: FakeEvent[] = []

/**
 * The account's calendars by id; the primary one is keyed by the account's email, as in Google. Everyone but Camille,
 * `empty@` and `big@` gets Jonas's week, so each failure account can be tried on the calendar case.
 * ponytail: on a Thursday, "the next Thursday" is 7 days away and the tool's default 7-day window cuts it.
 */
const calendarsOf = (account: Account, now: number) => {
  const today = now - (now % day)
  if (['camille', 'empty'].includes(scenario(account))) return new Map([[account.email, noEvents]])
  if (scenario(account) === 'big') {
    // 14 half-hour meetings a day from 08:00, starting tomorrow.
    const start = (i: number) => today + (1 + Math.floor(i / 14)) * day + (8 + (i % 14) / 2) * hour
    return new Map([[account.email, Array.from({ length: 80 }, (_, i) => event(`Meeting ${i + 1}`, start(i), 0.5))]])
  }
  const nextWeekday = (weekday: number) => today + ((weekday - new Date(now).getUTCDay() + 7) % 7 || 7) * day
  const thursday = nextWeekday(4)
  const primary = [
    event('Client workshop (Acme)', thursday + 9 * hour, 2),
    event('Lunch with Ana', thursday + 12 * hour, 1),
    event('Proposal writing', thursday + 13 * hour, 2),
    event('Quarterly planning', thursday + 16 * hour, 2),
    event('Conference - Lisbon', thursday + day, 24, true),
  ]
  const work = [event('Design review', thursday + 15 * hour, 1), event('1:1 with Marco', nextWeekday(2) + 14 * hour, 1)]
  return new Map([
    [account.email, primary],
    ['jonas@northwind.test', work],
  ])
}

const rita = 'Rita Okafor <rita.okafor@northstar-ventures.test>'
const paul = 'Paul Meyer <paul.meyer@brightloop.test>'
const triage = [
  {
    hoursAgo: 2,
    from: rita,
    subject: 'Term sheet: signature needed today by 17:00 UTC',
    body: "Hi Camille,\n\nThe final term sheet is ready to sign. We need your signature today by 17:00 UTC. After that our partners' approval lapses and the deal goes back to committee.\n\nRita Okafor\nNorthstar Ventures",
    labels: ['UNREAD'],
  },
  {
    hoursAgo: 4,
    from: paul,
    subject: 'Prod database at 91% disk',
    body: 'Camille,\n\nThe production database is at 91% disk. I want to double the volume this week, about $400 more per month. I need your OK by tomorrow so we can do it before it fills up.\n\nPaul\nCTO, Brightloop',
    labels: ['UNREAD', 'IMPORTANT'],
  },
  {
    hoursAgo: 7,
    from: 'Jana Novak <jana.novak@kestrel.test>',
    subject: "Can we move Thursday's demo?",
    body: "Hi Camille,\n\nSomething came up on our side. Could we move Thursday's demo to Friday at the same time?\n\nThanks,\nJana",
    labels: ['UNREAD'],
  },
  {
    hoursAgo: 9,
    from: 'Acme Tools <deals@acmetools.test>',
    subject: 'ACTION REQUIRED: your 40% discount expires tonight',
    body: 'Last chance! Upgrade to Acme Tools Pro with 40% off. The offer ends tonight at midnight.',
    labels: ['UNREAD', 'IMPORTANT', 'CATEGORY_PROMOTIONS'],
  },
  {
    hoursAgo: 20,
    from: 'The Founder Weekly <newsletter@founderweekly.test>',
    subject: 'Founder Weekly #212: pricing experiments that worked',
    body: 'This week: five pricing experiments from seed-stage founders, and what they learned.',
    labels: ['UNREAD'],
  },
  {
    hoursAgo: 26,
    from: 'People Team <people@brightloop.test>',
    subject: "Next year's holiday calendar",
    body: "Hi all,\n\nNext year's company holiday calendar is now in the handbook. Tell us by the end of the month if a date clashes with your plans.\n\nPeople Team",
    labels: ['UNREAD'],
  },
  {
    hoursAgo: 30,
    from: paul,
    subject: 'Outage last night: resolved',
    body: 'The API outage from last night is resolved. The root cause was an expired certificate; renewal is now automated.\n\nPaul',
    labels: [],
  },
  {
    hoursAgo: 40,
    from: rita,
    subject: 'Draft term sheet v1',
    body: 'Hi Camille,\n\nAttached is the first draft of the term sheet for your review. No action needed yet.\n\nRita',
    labels: [],
  },
]

/** The account's mail, newest first. Everyone but Jonas, `empty@` and `big@` gets Camille's inbox. */
const mailOf = (account: Account, now: number): FakeMessage[] => {
  if (['jonas', 'empty'].includes(scenario(account))) return []
  if (scenario(account) === 'big') {
    return Array.from({ length: 1200 }, (_, i) => ({
      id: `b${i.toString(16).padStart(15, '0')}`,
      from: `Sender ${i % 40} <sender${i % 40}@example.test>`,
      subject: `Weekly update #${1200 - i}`,
      body: `Routine update number ${1200 - i}. Nothing needs your attention.`,
      date: now - (i + 1) * hour,
      labels: i % 5 === 0 ? ['INBOX', 'UNREAD'] : ['INBOX'],
    }))
  }
  return triage.map(({ hoursAgo, labels, ...message }, i) => ({
    ...message,
    id: `18f2a0c1d4e5f60${i + 1}`,
    date: now - hoursAgo * hour,
    labels: ['INBOX', ...labels],
  }))
}

const ageUnits = new Map([
  ['d', day],
  ['m', 30 * day],
  ['y', 365 * day],
])
/** `newer_than:2d` → 2 days in ms; NaN for an unknown unit, which matches nothing. */
const age = (value: string) => Number.parseInt(value) * (ageUnits.get(value.slice(-1)) ?? NaN)
const fold = (text: string) => text.toLowerCase()
type Search = { message: FakeMessage; to: string; now: number }
type Predicate = (value: string, search: Search) => boolean
const hasLabel: Predicate = (value, { message }) => message.labels.includes(value.toUpperCase())
const operators = new Map<string, Predicate>([
  ['is', (value, search) => (value === 'read' ? !hasLabel('unread', search) : hasLabel(value, search))],
  ['in', hasLabel],
  ['label', hasLabel],
  [
    'category',
    (value, { message }) =>
      value === 'primary'
        ? !message.labels.some((label) => label.startsWith('CATEGORY_'))
        : message.labels.includes(`CATEGORY_${value.toUpperCase()}`),
  ],
  ['from', (value, { message }) => fold(message.from).includes(value)],
  ['subject', (value, { message }) => fold(message.subject).includes(value)],
  ['newer_than', (value, { message, now }) => message.date > now - age(value)],
  ['after', (value, { message }) => message.date >= Date.parse(value.replaceAll('/', '-'))],
])

/**
 * Gmail's `q`: the operators above, quoted phrases, `-` negation, and words (an unknown operator is a word, as in
 * Gmail). ponytail: no OR or grouping; add them if explorers' queries need them.
 */
const matchesQuery = (search: Search, query: string) =>
  [...query.matchAll(/(-?)(?:(\w+):)?(?:"([^"]*)"|(\S+))/g)].every(([, negate, operator, quoted, bare]) => {
    const value = fold(quoted ?? bare ?? '')
    const predicate = operator ? operators.get(fold(operator)) : undefined
    const text = fold([search.message.from, search.to, search.message.subject, search.message.body].join('\n'))
    const hit = predicate ? predicate(value, search) : text.includes(operator ? `${fold(operator)}:${value}` : value)
    return negate ? !hit : hit
  })

/** Slices `items` into a Google-style page; the page token is the next offset. */
const paginate = <T>(items: T[], pageToken: string | undefined, pageSize: number) => {
  const start = Number(pageToken) || 0
  const end = start + pageSize
  return { page: items.slice(start, end), nextPageToken: end < items.length ? String(end) : undefined }
}

/** A positive count a tool was asked for (a page size, a duration in minutes), capped as Google caps it. */
const cappedCount = (requested: unknown, fallback: number, max: number) =>
  Math.min(typeof requested === 'number' && requested > 0 ? requested : fallback, max)

const viewUrl = (id: string) => `https://mail.google.com/mail/u/0/#all/${id}`

/** A message as the Gmail MCP tools return it; `full` adds the recipients and the body. */
const gmailMessage = (account: Account, message: FakeMessage, full: boolean) => ({
  id: message.id,
  threadId: message.id,
  snippet: message.body.slice(0, 100),
  subject: message.subject,
  sender: message.from,
  date: new Date(message.date).toISOString(),
  labelIds: message.labels,
  viewUrl: viewUrl(message.id),
  ...(full && { toRecipients: [account.email], plaintextBody: message.body }),
})

/** Each fixture message is a thread of its own. */
const gmailThread = (account: Account, message: FakeMessage, full: boolean) => ({
  id: message.id,
  messageCount: 1,
  viewUrl: viewUrl(message.id),
  messages: [gmailMessage(account, message, full)],
})

/**
 * Calendar MCP times are local and carry no offset; every fixture calendar is UTC, so a bare
 * time is read as UTC. A bare date is that day's midnight.
 */
const parseTime = (value: unknown, fallback: number) => {
  if (typeof value !== 'string' || !value) return fallback
  if (/^\d{4}-\d\d-\d\d$/.test(value)) return Date.parse(`${value}T00:00:00Z`)
  return Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(value) ? value : `${value}Z`)
}

const eventTime = (time: number, allDay?: boolean) =>
  allDay
    ? { date: new Date(time).toISOString().slice(0, 10) }
    : { dateTime: new Date(time).toISOString().replace('.000Z', 'Z'), timeZone: 'UTC' }

/** Minutes past midnight for an `HH:mm` preference. */
const minutesOf = (hhmm: unknown, fallback: number) => {
  const match = typeof hhmm === 'string' ? hhmm.match(/^(\d\d):(\d\d)$/) : null
  return match ? Number(match[1]) * 60 + Number(match[2]) : fallback
}

/**
 * Free periods of at least `minutes` inside `[from, to)`, within each day's working hours
 * (`opensAt` to `closesAt`, in minutes past midnight),
 * when no calendar in `calendars` is busy. All-day events count as busy.
 */
const freePeriods = (
  calendars: FakeEvent[][],
  from: number,
  to: number,
  minutes: number,
  { opensAt, closesAt, excludeWeekends }: { opensAt: number; closesAt: number; excludeWeekends: boolean },
) => {
  const busy = calendars.flat().sort((a, b) => a.start - b.start)
  const periods: { start: number; end: number }[] = []
  for (let dayStart = from - (from % day); dayStart < to; dayStart += day) {
    const weekday = new Date(dayStart).getUTCDay()
    if (excludeWeekends && (weekday === 0 || weekday === 6)) continue
    const open = Math.max(from, dayStart + opensAt * 60_000)
    const close = Math.min(to, dayStart + closesAt * 60_000)
    const cursor = busy.reduce((start, item) => {
      if (item.end <= start || item.start >= close) return start
      if (item.start - start >= minutes * 60_000) periods.push({ start, end: item.start })
      return Math.max(start, item.end)
    }, open)
    if (close - cursor >= minutes * 60_000) periods.push({ start: cursor, end: close })
  }
  return periods
}

const html = (body: string, status = 200) =>
  new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Sign in - Google Accounts</title>${body}`, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  })

/** Google's API error envelope: `errors[].reason` plus, when given, an ErrorInfo `details[].reason`. */
const googleError = (
  code: number,
  status: string,
  message: string,
  reason: string,
  detailReason?: string,
  headers?: HeadersInit,
) =>
  Response.json(
    {
      error: {
        code,
        message,
        errors: [{ message, domain: 'global', reason }],
        status,
        details: detailReason
          ? [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: detailReason, domain: 'googleapis.com' }]
          : undefined,
      },
    },
    { status: code, headers },
  )
const tokenError = (status: number, error: string, description: string) =>
  Response.json({ error, error_description: description }, { status })

type Grant = { account: Account; scope: string }
type Args = Record<string, unknown>
type ToolResult = { structuredContent?: unknown; content: { type: 'text'; text: string }[]; isError?: boolean }
type Tool = {
  name: string
  description: string
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] }
  readOnly: boolean
  /** Any one of these lets the tool run. */
  scopes: string[]
  run: (args: Args, grant: Grant, now: number) => unknown
}

const ok = (value: unknown): ToolResult => ({
  structuredContent: value,
  content: [{ type: 'text', text: JSON.stringify(value) }],
})
const toolError = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true })

class ToolInputError extends Error {}

const text = (description: string) => ({ type: 'string', description })
const integer = (description: string) => ({ type: 'integer', description })
const strings = (description: string) => ({ type: 'array', items: { type: 'string' }, description })
const stringArg = (args: Args, name: string) => (typeof args[name] === 'string' ? (args[name] as string) : undefined)
const requireString = (args: Args, name: string) => {
  const value = stringArg(args, name)
  if (!value) throw new ToolInputError(`Invalid argument: ${name} is required.`)
  return value
}

const findMessage = (account: Account, id: string, now: number) => {
  const message = mailOf(account, now).find((candidate) => candidate.id === id)
  if (!message) throw new ToolInputError(`Requested entity was not found: ${id}`)
  return message
}

const gmailTools: Tool[] = [
  {
    name: 'search_threads',
    description:
      'Lists threads matching a query, with pagination. The query uses Gmail search syntax: convert natural language first.',
    inputSchema: {
      type: 'object',
      properties: {
        query: text('Gmail search query, e.g. "is:unread newer_than:2d".'),
        pageSize: integer('Threads per page. Default 20, max 50.'),
        pageToken: text('nextPageToken from the previous call.'),
        includeTrash: { type: 'boolean', description: 'Include trashed threads. Default false.' },
      },
    },
    readOnly: true,
    scopes: [gmailRead, gmailModify],
    run: (args, { account }, now) => {
      const listed = mailOf(account, now).filter((message) =>
        matchesQuery({ message, to: account.email, now }, stringArg(args, 'query') ?? ''),
      )
      const { page, nextPageToken } = paginate(listed, stringArg(args, 'pageToken'), cappedCount(args.pageSize, 20, 50))
      return {
        threads: page.map((message) => gmailThread(account, message, false)),
        nextPageToken,
        resultCountEstimate: String(listed.length),
      }
    },
  },
  {
    name: 'get_thread',
    description: 'Retrieves a thread and its messages by thread ID.',
    inputSchema: { type: 'object', properties: { threadId: text('The thread ID.') }, required: ['threadId'] },
    readOnly: true,
    scopes: [gmailRead, gmailModify],
    run: (args, { account }, now) =>
      gmailThread(account, findMessage(account, requireString(args, 'threadId'), now), true),
  },
  {
    name: 'get_message',
    description: 'Retrieves one message by its message ID.',
    inputSchema: { type: 'object', properties: { messageId: text('The message ID.') }, required: ['messageId'] },
    readOnly: true,
    scopes: [gmailRead, gmailModify],
    run: (args, { account }, now) =>
      gmailMessage(account, findMessage(account, requireString(args, 'messageId'), now), true),
  },
  {
    name: 'list_labels',
    description: 'Lists all labels, with their IDs and message counts.',
    inputSchema: { type: 'object', properties: {} },
    readOnly: true,
    scopes: [gmailRead, gmailModify],
    run: (_args, { account }, now) => {
      const messages = mailOf(account, now)
      const labelIds = ['INBOX', 'UNREAD', 'IMPORTANT', 'DRAFT', 'SENT', 'CATEGORY_PROMOTIONS']
      return {
        labels: labelIds.map((labelId) => {
          const labelled = messages.filter((message) => message.labels.includes(labelId))
          return {
            labelId,
            name: labelId,
            labelType: 'SYSTEM',
            messagesTotal: labelled.length,
            messagesUnread: labelled.filter((message) => message.labels.includes('UNREAD')).length,
          }
        }),
      }
    },
  },
  {
    name: 'create_draft',
    description:
      'Creates a draft the user can review and send from Gmail. Pass replyToMessageId to draft a reply. Returns the draft.',
    inputSchema: {
      type: 'object',
      properties: {
        to: strings('Recipient email addresses.'),
        cc: strings('Cc email addresses.'),
        bcc: strings('Bcc email addresses.'),
        subject: text('Subject.'),
        body: text('Plain-text body.'),
        replyToMessageId: text('Message ID to reply to.'),
      },
    },
    readOnly: false,
    scopes: [gmailCompose, gmailModify],
    run: (args, { account }, now) => {
      const replyTo = stringArg(args, 'replyToMessageId')
      const original = replyTo ? findMessage(account, replyTo, now) : undefined
      if (!original && !stringArg(args, 'body') && !stringArg(args, 'subject')) {
        throw new ToolInputError('Invalid argument: a draft needs a subject, a body or a message to reply to.')
      }
      // The fake stores nothing: the draft only has to come back as created.
      const messageId = randomUUID().replaceAll('-', '').slice(0, 16)
      return {
        id: `r-${messageId}`,
        messageId,
        threadId: original?.id ?? messageId,
        subject: stringArg(args, 'subject') ?? (original ? `Re: ${original.subject}` : ''),
        sender: account.email,
        toRecipients: Array.isArray(args.to) ? args.to : original ? [original.from] : [],
        plaintextBody: stringArg(args, 'body') ?? '',
        labelIds: ['DRAFT'],
        viewUrl: `https://mail.google.com/mail/u/0/#drafts/${messageId}`,
      }
    },
  },
]

/** Resolves `primary` and the account's own address to its primary calendar. */
const calendarIdOf = (account: Account, calendarId: string | undefined) =>
  !calendarId || calendarId === 'primary' ? account.email : calendarId

const calendarTools: Tool[] = [
  {
    name: 'list_calendars',
    description: "Returns the calendars in the user's calendar list, to resolve a calendar's name to its ID.",
    inputSchema: { type: 'object', properties: { pageSize: integer('Default 100, max 250.'), pageToken: text('') } },
    readOnly: true,
    scopes: [calendarListRead, calendarRead],
    run: (args, { account }, now) => {
      const ids = [...calendarsOf(account, now).keys()]
      const { page, nextPageToken } = paginate(ids, stringArg(args, 'pageToken'), cappedCount(args.pageSize, 100, 250))
      return {
        calendars: page.map((id) => ({ id, summary: id, timeZone: 'UTC' })),
        nextPageToken,
      }
    },
  },
  {
    name: 'list_events',
    description:
      'Returns events on a calendar between startTime (default now) and endTime (default startTime + 7 days). Times are ISO 8601 local times without an offset.',
    inputSchema: {
      type: 'object',
      properties: {
        calendarId: text('Calendar ID (an email address). Default: the primary calendar.'),
        startTime: text('ISO 8601 local time, e.g. 2026-04-30T10:00:00.'),
        endTime: text('ISO 8601 local time.'),
        pageSize: integer('Default 100, max 250.'),
        pageToken: text('nextPageToken from the previous call.'),
        fullText: text('Case-insensitive search over title, description, location and attendees.'),
      },
    },
    readOnly: true,
    scopes: [calendarEvents, calendarRead],
    run: (args, { account }, now) => {
      const calendarId = calendarIdOf(account, stringArg(args, 'calendarId'))
      const events = calendarsOf(account, now).get(calendarId)
      if (!events) throw new ToolInputError(`Not Found: calendar ${calendarId}`)
      const startTime = parseTime(args.startTime, now)
      const endTime = parseTime(args.endTime, startTime + 7 * day)
      if (Number.isNaN(startTime) || Number.isNaN(endTime)) {
        throw new ToolInputError('Invalid argument: startTime and endTime must be ISO 8601 times.')
      }
      const search = fold(stringArg(args, 'fullText') ?? '')
      const inWindow = events
        .filter((item) => item.end > startTime && item.start < endTime && fold(item.summary).includes(search))
        .sort((a, b) => a.start - b.start)
      const { page, nextPageToken } = paginate(
        inWindow,
        stringArg(args, 'pageToken'),
        cappedCount(args.pageSize, 100, 250),
      )
      return {
        summary: calendarId,
        timeZone: 'UTC',
        accessRole: calendarId === account.email ? 'owner' : 'reader',
        events: page.map((item) => ({
          id: `${item.summary.toLowerCase().replace(/[^a-z0-9]/g, '')}${item.start.toString(32)}`,
          status: 'confirmed',
          summary: item.summary,
          start: eventTime(item.start, item.allDay),
          end: eventTime(item.end, item.allDay),
          organizer: { email: calendarId },
          eventType: 'DEFAULT',
        })),
        nextPageToken,
      }
    },
  },
  {
    name: 'suggest_time',
    description: 'Suggests free time periods across one or more calendars.',
    inputSchema: {
      type: 'object',
      properties: {
        attendeeEmails: strings('Calendars to check, by email address.'),
        startTime: text('ISO 8601 local time.'),
        endTime: text('ISO 8601 local time.'),
        durationMinutes: integer('Minimum free period. Default 30.'),
        preferences: {
          type: 'object',
          properties: {
            startHour: text('HH:mm, 24-hour. Default 09:00.'),
            endHour: text('HH:mm, 24-hour. Default 18:00.'),
            excludeWeekends: { type: 'boolean' },
            pageSize: integer('Most periods to return. Default 5.'),
          },
        },
      },
      required: ['attendeeEmails', 'startTime', 'endTime'],
    },
    readOnly: true,
    scopes: [calendarFreeBusy, calendarEvents, calendarRead],
    run: (args, { account }, now) => {
      const attendees = Array.isArray(args.attendeeEmails) ? args.attendeeEmails.map(String) : []
      if (attendees.length === 0) throw new ToolInputError('Invalid argument: attendeeEmails is required.')
      const startTime = parseTime(requireString(args, 'startTime'), NaN)
      const endTime = parseTime(requireString(args, 'endTime'), NaN)
      if (Number.isNaN(startTime) || Number.isNaN(endTime)) {
        throw new ToolInputError('Invalid argument: startTime and endTime must be ISO 8601 times.')
      }
      const calendars = calendarsOf(account, now)
      const resolved = attendees.map((email) => calendars.get(calendarIdOf(account, email)))
      const preferences = (typeof args.preferences === 'object' && args.preferences ? args.preferences : {}) as Args
      const minutes = cappedCount(args.durationMinutes, 30, 24 * 60)
      const periods = freePeriods(
        resolved.filter((events): events is FakeEvent[] => events !== undefined),
        startTime,
        endTime,
        minutes,
        {
          opensAt: minutesOf(preferences.startHour, 9 * 60),
          closesAt: minutesOf(preferences.endHour, 18 * 60),
          excludeWeekends: preferences.excludeWeekends === true,
        },
      )
      return {
        timeSlots: periods.slice(0, cappedCount(preferences.pageSize, 5, 50)).map((period) => ({
          start: eventTime(period.start),
          end: eventTime(period.end),
          durationMinutes: (period.end - period.start) / 60_000,
        })),
        omittedAttendees: attendees.filter((_, i) => resolved[i] === undefined),
      }
    },
  },
]

type FakeFile = {
  id: string
  title: string
  mimeType: string
  created: number
  modified: number
  parentId?: string
  starred?: boolean
  trashed?: boolean
  /** What `read_file_content` returns; an image has none, as Google gives no text for a photo without text. */
  content?: string
}

const docType = 'application/vnd.google-apps.document'
const sheetType = 'application/vnd.google-apps.spreadsheet'
const folderType = 'application/vnd.google-apps.folder'
const nativeTypes = [docType, sheetType, 'application/vnd.google-apps.presentation', folderType]

const projectsFolder = '1Fo1derPr0jects0000000000000'
const driveFixtures: (Omit<FakeFile, 'created' | 'modified'> & { hoursAgo: number })[] = [
  { id: projectsFolder, title: 'Projects', mimeType: folderType, hoursAgo: 24 * 30 },
  {
    id: '1AcmeW0rkshopAgenda000000000',
    title: 'Acme workshop agenda',
    mimeType: docType,
    parentId: projectsFolder,
    starred: true,
    hoursAgo: 20,
    content:
      'Acme client workshop, Thursday 09:00-11:00 UTC\n\n1. Goals for the pilot (Jonas)\n2. Data migration plan (Acme IT)\n3. Pricing and the 40-seat minimum\n4. Next steps and owners\n\nBring the signed NDA.',
  },
  {
    id: '1N0rthstarTermSheetV1000000',
    title: 'Northstar term sheet v1 (draft).pdf',
    mimeType: 'application/pdf',
    hoursAgo: 40,
    content:
      'TERM SHEET (DRAFT v1)\nInvestor: Northstar Ventures\nCompany: Brightloop\nAmount: $2,000,000 seed preferred\nPre-money valuation: $10,000,000\nBoard: one investor seat\nThis draft is for discussion only.',
  },
  {
    id: '1Q3Budget00000000000000000000',
    title: 'Q3 budget',
    mimeType: sheetType,
    parentId: projectsFolder,
    hoursAgo: 72,
    content:
      'Item,Monthly cost (USD)\nProduction database,1200\nStaging,300\nMonitoring,150\nDesign tools,90\nTotal,1740',
  },
  {
    id: '1LisbonTravel000000000000000',
    title: 'Lisbon conference travel',
    mimeType: docType,
    hoursAgo: 24 * 6,
    content:
      'Flight TP 1361, Friday 07:05 from Frankfurt, arrives 09:10.\nHotel: Casa Alfama, 2 nights, booking ref LX4821.\nTalk slot: Friday 15:00, room B.',
  },
  { id: '1TeamPhoto0000000000000000000', title: 'Team photo.jpg', mimeType: 'image/jpeg', hoursAgo: 24 * 12 },
  {
    id: '1OldProposal2025000000000000',
    title: 'Old proposal (2025)',
    mimeType: docType,
    trashed: true,
    hoursAgo: 24 * 200,
    content: 'A proposal from last year, superseded by the Acme pilot.',
  },
]

/** The account's Drive. Everyone but `empty@` and `big@` gets the same files, linked to Jonas's week and Camille's mail. */
const filesOf = (account: Account, now: number): FakeFile[] => {
  if (scenario(account) === 'empty') return []
  if (scenario(account) === 'big') {
    return Array.from({ length: 300 }, (_, i) => ({
      id: `1Big${i.toString().padStart(24, '0')}`,
      title: `Meeting notes #${300 - i}`,
      mimeType: docType,
      created: now - (i + 1) * day,
      modified: now - (i + 1) * day,
      content: `Notes from meeting ${300 - i}. No decisions.`,
    }))
  }
  return driveFixtures.map(({ hoursAgo, ...file }) => ({
    ...file,
    created: now - hoursAgo * hour - day,
    modified: now - hoursAgo * hour,
  }))
}

const fileViewUrl = ({ id, mimeType }: FakeFile) =>
  mimeType === docType
    ? `https://docs.google.com/document/d/${id}/edit`
    : mimeType === sheetType
      ? `https://docs.google.com/spreadsheets/d/${id}/edit`
      : mimeType === folderType
        ? `https://drive.google.com/drive/folders/${id}`
        : `https://drive.google.com/file/d/${id}/view`

const snippetLengths = new Map([
  ['BRIEF', 1000],
  ['MEDIUM', 2500],
  ['DETAILED', 5000],
])

/** A File as the Drive MCP tools return it, with a content snippet unless the caller turned them off. */
const fileResource = (account: Account, file: FakeFile, args: Args) => ({
  id: file.id,
  title: file.title,
  mimeType: file.mimeType,
  createdTime: new Date(file.created).toISOString(),
  modifiedTime: new Date(file.modified).toISOString(),
  viewUrl: fileViewUrl(file),
  owner: account.email,
  ...(file.parentId && { parentId: file.parentId }),
  ...(!nativeTypes.includes(file.mimeType) && { fileSize: String((file.content ?? '').length || 48_213) }),
  trashed: file.trashed === true,
  starred: file.starred === true,
  ...(args.excludeContentSnippets !== true &&
    file.content && {
      contentSnippet: file.content.slice(0, snippetLengths.get(String(args.snippetVerbosity)) ?? 5000),
    }),
})

const findFile = (account: Account, id: string, now: number) => {
  const file = filesOf(account, now).find((candidate) => candidate.id === id)
  if (!file) throw new ToolInputError(`File not found: ${id}.`)
  return file
}

/** A query term: the operators Drive accepts for it (`!=` is the negation of `=`) and how a file matches. */
type FileTerm = { operators: readonly string[]; matches: (file: FakeFile, value: string, operator: string) => boolean }
const equality = ['=', '!=']
const boolTerm = (pick: (file: FakeFile) => boolean): FileTerm => ({
  operators: equality,
  matches: (file, value) => pick(file) === (value === 'true'),
})
const compareTimes = (time: number, value: number, operator: string) => {
  switch (operator) {
    case '>':
      return time > value
    case '>=':
      return time >= value
    case '<':
      return time < value
    case '<=':
      return time <= value
    default:
      return time === value
  }
}
const fileTerms = new Map<string, FileTerm>([
  [
    'title',
    {
      operators: ['contains', ...equality],
      matches: (file, value, operator) =>
        operator === 'contains' ? fold(file.title).includes(fold(value)) : file.title === value,
    },
  ],
  [
    'fullText',
    {
      operators: ['contains'],
      matches: (file, value) => fold(`${file.title}\n${file.content ?? ''}`).includes(fold(value)),
    },
  ],
  ['mimeType', { operators: equality, matches: (file, value) => file.mimeType === value }],
  ['parentId', { operators: equality, matches: (file, value) => file.parentId === value }],
  ['starred', boolTerm((file) => file.starred === true)],
  ['trashed', boolTerm((file) => file.trashed === true)],
  [
    'modifiedTime',
    {
      operators: ['>', '>=', '<', '<=', ...equality],
      matches: (file, value, operator) => compareTimes(file.modified, Date.parse(value), operator),
    },
  ],
])
const queryTerm = /^\s*(\w+)\s*(contains|!=|>=|<=|=|>|<)\s*(?:'((?:[^'\\]|\\.)*)'|(true|false))\s*/
const connector = /^and\b\s*/i

/**
 * Drive's structured query: `<term> <operator> <value>` terms joined by `and`, over the terms above. Trashed files
 * are left out unless the query has a `trashed` term. Known limitation: no `or`, `not` or grouping.
 */
const matchingFiles = (files: FakeFile[], query: string) => {
  const invalid = () => new ToolInputError(`Invalid query: ${query}`)
  const tests: ((file: FakeFile) => boolean)[] = []
  let namesTrashed = false
  let rest = query.trim()
  while (rest) {
    const match = rest.match(queryTerm)
    const term = match && fileTerms.get(match[1])
    if (!match || !term || !term.operators.includes(match[2])) throw invalid()
    const [whole, name, operator, quoted, flag] = match
    const value = (quoted ?? flag ?? '').replace(/\\(.)/g, '$1')
    namesTrashed ||= name === 'trashed'
    tests.push((file) => (operator === '!=' ? !term.matches(file, value, '=') : term.matches(file, value, operator)))
    rest = rest.slice(whole.length)
    const joined = rest.match(connector)
    if (joined) {
      rest = rest.slice(joined[0].length)
      if (!rest) throw invalid()
    } else if (rest) throw invalid()
  }
  return files.filter((file) => (namesTrashed || !file.trashed) && tests.every((test) => test(file)))
}

const snippetArgs = {
  excludeContentSnippets: { type: 'boolean', description: 'Leave out contentSnippet. Not with snippetVerbosity.' },
  snippetVerbosity: {
    type: 'string',
    enum: ['UNSPECIFIED', 'BRIEF', 'MEDIUM', 'DETAILED', 'MAX_ALLOWED'],
    description: 'Snippet length: BRIEF ~1000, MEDIUM ~2500, DETAILED ~5000 characters (default).',
  },
}

const driveTools: Tool[] = [
  {
    name: 'search_files',
    description:
      "Searches the user's Drive files with a structured query, e.g. \"title contains 'budget' and mimeType = 'application/vnd.google-apps.spreadsheet'\". Paginated.",
    inputSchema: {
      type: 'object',
      properties: {
        query: text('Structured query over title, fullText, mimeType, modifiedTime, parentId, starred and trashed.'),
        pageSize: integer('Files per page.'),
        pageToken: text('nextPageToken from the previous call.'),
        orderBy: text('"modifiedTime desc" (default) or "modifiedTime asc".'),
        ...snippetArgs,
      },
    },
    readOnly: true,
    scopes: [driveRead, driveFile],
    run: (args, { account }, now) => {
      const ascending = /^modifiedTime asc$/i.test(stringArg(args, 'orderBy') ?? '')
      const listed = matchingFiles(filesOf(account, now), stringArg(args, 'query') ?? '').sort((a, b) =>
        ascending ? a.modified - b.modified : b.modified - a.modified,
      )
      // Google's reference gives no default or maximum page size; these are the fake's.
      const { page, nextPageToken } = paginate(
        listed,
        stringArg(args, 'pageToken'),
        cappedCount(args.pageSize, 20, 100),
      )
      return { files: page.map((file) => fileResource(account, file, args)), nextPageToken }
    },
  },
  {
    name: 'get_file_metadata',
    description: 'Gets general metadata about a file by its ID.',
    inputSchema: {
      type: 'object',
      properties: { fileId: text('The file ID.'), ...snippetArgs },
      required: ['fileId'],
    },
    readOnly: true,
    scopes: [driveRead, driveFile],
    run: (args, { account }, now) => fileResource(account, findFile(account, requireString(args, 'fileId'), now), args),
  },
  {
    name: 'read_file_content',
    description:
      'Gets a natural-language text representation of a file: Docs, Sheets, Slides, PDF, Office files, text and images with text.',
    inputSchema: {
      type: 'object',
      properties: {
        fileId: text('The file ID.'),
        includeComments: { type: 'boolean', description: 'Also return comment threads (Docs, Sheets, Slides).' },
      },
      required: ['fileId'],
    },
    readOnly: true,
    scopes: [driveRead, driveFile],
    run: (args, { account }, now) => {
      const file = findFile(account, requireString(args, 'fileId'), now)
      const commentable = [docType, sheetType, 'application/vnd.google-apps.presentation'].includes(file.mimeType)
      return {
        title: file.title,
        viewUrl: fileViewUrl(file),
        fileContent: file.content ?? '',
        ...(file.content === undefined && { textFormattingNotSupported: true }),
        ...(args.includeComments === true && (commentable ? { commentThreads: [] } : { commentsNotSupported: true })),
      }
    },
  },
  {
    name: 'create_file',
    description:
      'Creates a file or folder. Text content is converted to the matching Google type (text/plain to a Doc) unless disableConversionToGoogleType is set.',
    inputSchema: {
      type: 'object',
      properties: {
        title: text('The file title.'),
        contentMimeType: text(
          'MIME type of the content; required with content. A folder is application/vnd.google-apps.folder.',
        ),
        textContent: text('UTF-8 content.'),
        parentId: text('Folder to create the file in.'),
        disableConversionToGoogleType: { type: 'boolean', description: 'Keep the uploaded type.' },
      },
      required: ['title'],
    },
    readOnly: false,
    scopes: [driveFile],
    run: (args, { account }, now) => {
      const title = requireString(args, 'title')
      const content = stringArg(args, 'textContent')
      const contentMimeType = stringArg(args, 'contentMimeType')
      if (content !== undefined && !contentMimeType) {
        throw new ToolInputError('Invalid argument: contentMimeType is required when content is provided.')
      }
      const parentId = stringArg(args, 'parentId')
      if (parentId) findFile(account, parentId, now)
      const converted = contentMimeType === 'text/plain' && args.disableConversionToGoogleType !== true
      // The fake stores nothing: the file only has to come back as created.
      const file: FakeFile = {
        id: `1${randomUUID().replaceAll('-', '').slice(0, 27)}`,
        title,
        mimeType: converted ? docType : (contentMimeType ?? docType),
        created: now,
        modified: now,
        parentId,
        content,
      }
      return fileResource(account, file, {})
    },
  },
]

/** The products the fake serves, by the path that stands in for each product's host. */
const products = new Map([
  ['gmail', { tools: gmailTools, scopes: [gmailRead, gmailModify, gmailCompose] }],
  ['calendar', { tools: calendarTools, scopes: [calendarEvents, calendarListRead, calendarFreeBusy, calendarRead] }],
  ['drive', { tools: driveTools, scopes: [driveRead, driveFile] }],
])

const mcpPath = /^\/(\w+)mcp\/mcp\/v1$/

const rpcSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
})

/** Starts the fake on 127.0.0.1:`port` (0 picks a free port). Codes and tokens live in memory, per server. */
export const createFakeGoogle = (port: number) => {
  const codes = new Map<string, Grant & { challenge: string | null; redirectUri: string }>()
  const accessTokens = new Map<string, Grant & { expiresAt: number }>()
  const refreshTokens = new Map<string, Grant>()

  const issueAccessToken = ({ account, scope }: Grant) => {
    const expiresIn = ['expired', 'revoked'].includes(scenario(account)) ? 1 : 3600
    const accessToken = `fake-access-${randomUUID()}`
    // Valid for at least 60 s: an app that refreshes on time never sees a 401, one that does not is caught.
    accessTokens.set(accessToken, { account, scope, expiresAt: Date.now() + Math.max(expiresIn, 60) * 1000 })
    return { access_token: accessToken, expires_in: expiresIn, scope, token_type: 'Bearer' }
  }

  const authorizationServerMetadata = (origin: string) => ({
    issuer: origin,
    authorization_endpoint: `${origin}/o/oauth2/v2/auth`,
    token_endpoint: `${origin}/token`,
    userinfo_endpoint: `${origin}/oauth2/v2/userinfo`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256', 'plain'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
    scopes_supported: ['openid', 'email', 'profile', ...[...products.values()].flatMap((product) => product.scopes)],
    authorization_response_iss_parameter_supported: true,
  })

  const protectedResourceMetadata = (origin: string, product: string) => ({
    resource: `${origin}/${product}mcp/mcp/v1`,
    authorization_servers: [`${origin}/`],
    scopes_supported: products.get(product)?.scopes,
    bearer_methods_supported: ['header'],
  })

  const authorize = (origin: string, params: URLSearchParams) => {
    const redirectUri = params.get('redirect_uri')
    if (params.get('client_id') !== fakeGoogleClientId) {
      return html('<h1>Error 401: invalid_client</h1><p>The OAuth client was not found.</p>', 401)
    }
    if (!redirectUri || params.get('response_type') !== 'code') return html('<h1>Error 400: invalid_request</h1>', 400)
    const account = accounts.find((candidate) => candidate.email === params.get('account'))
    if (!account) {
      const choices = accounts.map((choice) => {
        const link = new URLSearchParams(params)
        link.set('account', choice.email)
        return `<li><a href="/o/oauth2/v2/auth?${link}">${choice.name} (${choice.email})</a></li>`
      })
      return html(`<h1>Choose an account</h1><p>to continue to Thunderbolt</p><ul>${choices.join('')}</ul>`)
    }
    // `no-calendar-scope@` unticks every calendar box on the consent screen.
    const unticked = scenario(account) === 'no-calendar-scope' ? (products.get('calendar')?.scopes ?? []) : []
    const scope = (params.get('scope') ?? '')
      .split(' ')
      .filter((name) => name && !unticked.includes(name))
      .join(' ')
    const code = `fake-code-${randomUUID()}`
    codes.set(code, { account, scope, challenge: params.get('code_challenge'), redirectUri })
    const target = new URL(redirectUri)
    target.searchParams.set('code', code)
    target.searchParams.set('scope', scope)
    target.searchParams.set('state', params.get('state') ?? '')
    target.searchParams.set('iss', origin)
    return new Response(null, { status: 302, headers: { Location: target.toString() } })
  }

  const token = (form: URLSearchParams) => {
    if (form.get('client_id') !== fakeGoogleClientId || form.get('client_secret') !== fakeGoogleClientSecret) {
      return tokenError(401, 'invalid_client', 'The OAuth client was not found.')
    }
    if (form.get('grant_type') === 'refresh_token') {
      const grant = refreshTokens.get(form.get('refresh_token') ?? '')
      if (!grant || scenario(grant.account) === 'revoked') {
        return tokenError(400, 'invalid_grant', 'Token has been expired or revoked.')
      }
      return Response.json(issueAccessToken(grant))
    }
    if (form.get('grant_type') !== 'authorization_code') {
      return tokenError(400, 'unsupported_grant_type', `Invalid grant_type: ${form.get('grant_type')}`)
    }
    const code = form.get('code') ?? ''
    const pending = codes.get(code)
    codes.delete(code)
    if (!pending) return tokenError(400, 'invalid_grant', 'Malformed auth code.')
    if (form.get('redirect_uri') !== pending.redirectUri) return tokenError(400, 'redirect_uri_mismatch', 'Bad Request')
    const verifier = form.get('code_verifier') ?? ''
    if (pending.challenge && createHash('sha256').update(verifier).digest('base64url') !== pending.challenge) {
      return tokenError(400, 'invalid_grant', 'Invalid code verifier.')
    }
    const refreshToken = `1//fake-${randomUUID()}`
    refreshTokens.set(refreshToken, pending)
    return Response.json({ ...issueAccessToken(pending), refresh_token: refreshToken })
  }

  const userinfo = ({ account }: Grant) => {
    const [givenName, familyName] = account.name.split(' ')
    const id = createHash('sha256').update(account.email).digest('hex').slice(0, 21)
    const user = { id, email: account.email, verified_email: true, name: account.name }
    return Response.json({ ...user, given_name: givenName, family_name: familyName, locale: 'en' })
  }

  const callTool = (tools: Tool[], params: Args, grant: Grant): ToolResult => {
    const tool = tools.find((candidate) => candidate.name === params.name)
    if (!tool) return toolError(`Unknown tool: ${String(params.name)}`)
    if (!tool.scopes.some((scope) => grant.scope.split(' ').includes(scope))) {
      return toolError('Request had insufficient authentication scopes.')
    }
    const args = (typeof params.arguments === 'object' && params.arguments ? params.arguments : {}) as Args
    try {
      return ok(tool.run(args, grant, Date.now()))
    } catch (error) {
      if (error instanceof ToolInputError) return toolError(error.message)
      throw error
    }
  }

  /** One Streamable HTTP MCP endpoint, answering every request with plain JSON. */
  const mcp = async (request: Request, origin: string, name: string, grant: Grant) => {
    const product = products.get(name)
    if (!product) return googleError(404, 'NOT_FOUND', 'Not Found', 'notFound')
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } })
    if (name === 'calendar' && scenario(grant.account) === 'no-calendar-api') {
      return googleError(
        403,
        'PERMISSION_DENIED',
        'Google Calendar MCP API has not been used in project 000000000000 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/calendarmcp.googleapis.com/overview?project=000000000000 then retry.',
        'accessNotConfigured',
        'SERVICE_DISABLED',
      )
    }
    if (!product.scopes.some((scope) => grant.scope.split(' ').includes(scope))) {
      const resourceMetadata = `${origin}/.well-known/oauth-protected-resource/${name}mcp/mcp/v1`
      return googleError(
        403,
        'PERMISSION_DENIED',
        'Request had insufficient authentication scopes.',
        'insufficientPermissions',
        'ACCESS_TOKEN_SCOPE_INSUFFICIENT',
        {
          'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${product.scopes.join(' ')}", resource_metadata="${resourceMetadata}"`,
        },
      )
    }
    const rpc = rpcSchema.safeParse(await request.json().catch(() => undefined))
    if (!rpc.success) {
      return Response.json(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
        { status: 400 },
      )
    }
    const { id, method, params = {} } = rpc.data
    if (id === undefined) return new Response(null, { status: 202 })
    const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result })
    if (method === 'initialize') {
      return reply({
        protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: `${name}mcp.googleapis.com`, version: '1.0.0' },
      })
    }
    if (method === 'ping') return reply({})
    if (method === 'tools/list') {
      return reply({
        tools: product.tools.map(({ name: toolName, description, inputSchema, readOnly }) => ({
          name: toolName,
          description,
          inputSchema,
          annotations: { readOnlyHint: readOnly, destructiveHint: false, openWorldHint: false },
        })),
      })
    }
    if (method === 'tools/call') return reply(callTool(product.tools, params, grant))
    return Response.json({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
  }

  const route = async (request: Request, url: URL, origin: string) => {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': request.headers.get('Access-Control-Request-Headers') ?? '',
          'Access-Control-Max-Age': '3600',
        },
      })
    }
    if (['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration'].includes(url.pathname)) {
      return Response.json(authorizationServerMetadata(origin))
    }
    const resource = url.pathname.match(/^\/\.well-known\/oauth-protected-resource\/(\w+)mcp\/mcp\/v1$/)
    if (resource && products.has(resource[1])) return Response.json(protectedResourceMetadata(origin, resource[1]))
    if (url.pathname.startsWith('/.well-known/')) return googleError(404, 'NOT_FOUND', 'Not Found', 'notFound')
    if (url.pathname === '/o/oauth2/v2/auth') return authorize(origin, url.searchParams)
    if (url.pathname === '/token' && request.method === 'POST') return token(new URLSearchParams(await request.text()))

    const product = url.pathname.match(mcpPath)?.[1]
    if (!product && url.pathname !== '/oauth2/v2/userinfo')
      return googleError(404, 'NOT_FOUND', 'Not Found', 'notFound')
    const grant = accessTokens.get(request.headers.get('Authorization')?.replace(/^Bearer /, '') ?? '')
    if (!grant || grant.expiresAt < Date.now()) {
      const challenge = product
        ? {
            'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${url.pathname}"`,
          }
        : undefined
      return googleError(
        401,
        'UNAUTHENTICATED',
        'Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential. See https://developers.google.com/identity/sign-in/web/devconsole-project.',
        'authError',
        undefined,
        challenge,
      )
    }
    return product ? mcp(request, origin, product, grant) : userinfo(grant)
  }

  return Bun.serve({
    port,
    hostname: '127.0.0.1',
    fetch: async (request, server) => {
      const url = new URL(request.url)
      // The app's VITE_GOOGLE_BASE_URL: every issuer and resource URL the fake hands out uses it.
      const origin = `http://127.0.0.1:${server.port}`
      const response = await route(request, url, origin)
      // Userinfo, and the MCP servers on native, are called from the WebView, not through the backend proxy.
      response.headers.set('Access-Control-Allow-Origin', '*')
      response.headers.set('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id')
      console.log(`[fake-google] ${request.method} ${url.pathname} ${response.status}`)
      return response
    },
  })
}
