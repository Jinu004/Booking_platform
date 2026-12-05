// When is a booking's reminder due? Pure rules: no database, network, timers or app imports.
// Everything is IST wall-clock (+05:30, no daylight saving). The result never depends on the process timezone.

const LEAD_HOURS = 2                      // reminder this long before the slot or session start
const MIN_MINUTES_BEFORE_SLOT = 30        // closer than this, nothing is sent (exactly this far still sends)
const EVENING_BEFORE_IF_SLOT_BEFORE = '10:00' // appointment and procedure slots earlier than this are reminded the evening before
const EVENING_BEFORE_TIME = '18:00'
const WINDOW_START = '07:00'              // sending allowed from this time (inclusive)
const WINDOW_END = '21:00'                // up to this time (exclusive)
const TOKEN_EARLIEST_DUE = '07:00'        // token mode is never due earlier than this on the booking date
const NO_TIME_DUE = '08:00'
const NO_TIME_LATEST = '18:00'            // a booking with no time is not reminded after this on its own day

const IST_OFFSET_MS = 330 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const MINUTE_MS = 60 * 1000
const SENDABLE_STATUSES = ['pending', 'confirmed']
const TIMED_TYPES = ['appointment', 'procedure'] // every other type is token mode

// Below, an "IST wall-clock value" is the IST date and time written as if it were UTC milliseconds, so it can be compared and
// formatted with the UTC methods only
const toIstWall = (now) => now.getTime() + IST_OFFSET_MS
const formatWall = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ')

// 'HH:MM' or 'HH:MM:SS' to minutes after midnight; null when missing or unreadable
function slotMinutes(value) {
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(String(value || '').trim())
  if (!match) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  return hours > 23 || minutes > 59 ? null : hours * 60 + minutes
}

// The IST wall-clock value of midnight of a 'YYYY-MM-DD' date; null when it is not a real date
function dayStart(dateText) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateText || ''))
  if (!match) return null
  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  return new Date(ms).toISOString().slice(0, 10) === dateText ? ms : null
}

// Today's and tomorrow's IST dates for a given moment
function istDates(now) {
  const wall = toIstWall(now)
  return {
    today: new Date(wall).toISOString().slice(0, 10),
    tomorrow: new Date(wall + DAY_MS).toISOString().slice(0, 10)
  }
}

const at = (day, hhmm) => day + slotMinutes(hhmm) * MINUTE_MS

function dueTime(day, slot, bookingType) {
  if (slot === null) return at(day, NO_TIME_DUE)
  const leadTime = day + (slot - LEAD_HOURS * 60) * MINUTE_MS
  if (!TIMED_TYPES.includes(bookingType)) return Math.max(leadTime, at(day, TOKEN_EARLIEST_DUE))
  if (slot < slotMinutes(EVENING_BEFORE_IF_SLOT_BEFORE)) return at(day - DAY_MS, EVENING_BEFORE_TIME)
  return leadTime
}

// The IST date of a creation moment given as a Date or an ISO string ending in Z; null when missing or unreadable.
// A string without Z is refused: it would be read in the process timezone.
function createdIstDate(value) {
  let ms = NaN
  if (value instanceof Date) ms = value.getTime()
  else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/.test(String(value || ''))) ms = Date.parse(value)
  return Number.isNaN(ms) ? null : new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10)
}

// A real walk-in is booked on the spot. One entered on an earlier day (a staff phone booking) is reminded like any other.
// When the creation day is unknown, no message is the safe choice.
function isSpotWalkin(createdAtUtc, bookingDate) {
  const created = createdIstDate(createdAtUtc)
  return created === null || created === bookingDate
}

/**
 * @param {object} input - { booking_date: 'YYYY-MM-DD', slot_time, booking_type, source, status, arrived: boolean, now: Date,
 *                          createdAtUtc?: Date or ISO string ending in Z (only read for source 'walkin') }
 * @returns {{ action: 'send'|'wait'|'skip', reason: string, dueAtIst: string|null }}
 */
function computeReminderDue({ booking_date, slot_time, booking_type, source, status, arrived, now, createdAtUtc }) {
  const skip = (reason, due = null) => ({ action: 'skip', reason, dueAtIst: due === null ? null : formatWall(due) })

  if (!SENDABLE_STATUSES.includes(status)) return skip('status')
  if (source === 'walkin' && isSpotWalkin(createdAtUtc, booking_date)) return skip('walkin')
  if (arrived) return skip('arrived')

  const day = dayStart(booking_date)
  if (day === null) return skip('bad_date')

  const slot = slotMinutes(slot_time)
  // A time that is there but cannot be read is not the same as no time: nothing is sent
  if (slot === null && String(slot_time ?? '').trim() !== '') return skip('bad_time')
  const due = dueTime(day, slot, booking_type)
  const dueAtIst = formatWall(due)
  const wall = toIstWall(now)

  if (wall < due) return { action: 'wait', reason: 'not_yet', dueAtIst }

  if (booking_date < istDates(now).today) return skip('past_date', due)
  if (slot !== null && day + slot * MINUTE_MS - wall < MIN_MINUTES_BEFORE_SLOT * MINUTE_MS) return skip('too_close_or_past', due)
  if (slot === null && wall > at(day, NO_TIME_LATEST)) return skip('no_time_too_late', due)

  const minuteOfDay = Math.floor((wall % DAY_MS) / MINUTE_MS)
  if (minuteOfDay < slotMinutes(WINDOW_START) || minuteOfDay >= slotMinutes(WINDOW_END)) {
    return { action: 'wait', reason: 'quiet_hours', dueAtIst }
  }
  return { action: 'send', reason: 'due', dueAtIst }
}

module.exports = {
  computeReminderDue,
  istDates,
  slotMinutes,
  LEAD_HOURS,
  MIN_MINUTES_BEFORE_SLOT,
  EVENING_BEFORE_IF_SLOT_BEFORE,
  EVENING_BEFORE_TIME,
  WINDOW_START,
  WINDOW_END,
  TOKEN_EARLIEST_DUE,
  NO_TIME_DUE,
  NO_TIME_LATEST
}
