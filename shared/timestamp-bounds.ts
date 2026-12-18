/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** The longest `userId` the usage routes accept. */
export const usageUserIdMaxLength = 255

/**
 * Whether `YYYY-MM-DD` and `HH:MM:SS` name a moment Postgres accepts. It fails on a 30 February, an hour 25, and
 * year 0000, which its calendar lacks.
 */
export const isRealDateTime = (date: string, time: string) => {
  const iso = `${date}T${time}Z`
  const parsed = new Date(iso)
  return (
    !date.startsWith('0000') &&
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 19) === iso.slice(0, 19)
  )
}

// Postgres reads a timestamp without an offset in the session's time zone, and rounds past six fractional digits.
const timestampBoundPattern =
  /^(?<date>\d{4}-\d{2}-\d{2})T(?<time>\d{2}:\d{2}:\d{2})(\.\d{1,6})?(Z|[+-](0\d|1[0-5]):[0-5]\d)$/

/**
 * Whether `bound` is a `from` or `to` the usage routes take: a real date and time, up to six fractional digits, and
 * `Z` or an offset. The server and the admin URL parser both use it, so a link never carries a bound the server refuses.
 */
export const isTimestampBound = (bound: string) => {
  const groups = timestampBoundPattern.exec(bound)?.groups
  return !!groups && isRealDateTime(groups.date, groups.time)
}
