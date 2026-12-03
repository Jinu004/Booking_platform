// Builds the "when" text of the appointment reminder: what goes after "on" in the template appointment_reminder_v2_.
// Pure: no database, network, logger or app imports. The result never depends on the process timezone.

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000

// { year, month (1-12), day } or null
function dateParts(value) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null
    // node-postgres turns a DATE column into local midnight, so the LOCAL parts are the stored date in every timezone
    return { year: value.getFullYear(), month: value.getMonth() + 1, day: value.getDate() }
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''))
  if (!match) return null
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  return { year, month, day }
}

// "Fri 4 Dec", with the year only when it is not the current year in IST
function dateText({ year, month, day }, now) {
  const weekday = WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()]
  const currentYear = new Date(now.getTime() + IST_OFFSET_MS).getUTCFullYear()
  return `${weekday} ${day} ${MONTHS[month - 1]}${year === currentYear ? '' : ` ${year}`}`
}

// "HH:MM" or "HH:MM:SS" to "3:30 PM"; null when it cannot be read
function clockText(value) {
  const match = /^(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(String(value).trim())
  if (!match) return null
  const hour = Number(match[1])
  if (hour > 23 || Number(match[2]) > 59) return null
  return `${hour % 12 || 12}:${match[2]} ${hour >= 12 ? 'PM' : 'AM'}`
}

/**
 * A booking with a token number is a token booking; without one it is timed (appointment, procedure) or has no time.
 * @param {object} booking - { booking_date, slot_time, token_number }
 * @param {Date} [now] - only used to decide whether the year is shown
 * @returns {string} never empty, never throws
 */
function formatReminderWhen(booking, now = new Date()) {
  const parts = dateParts(booking?.booking_date)
  // The reminder job selects today's bookings only, so "today" is still true if the date cannot be read
  if (!parts) return 'today'
  const date = dateText(parts, now)

  const hasToken = booking.token_number != null
  if (!booking.slot_time) return hasToken ? `${date}, Token #${booking.token_number}` : date

  const time = clockText(booking.slot_time)
  if (!time) return date
  return hasToken
    ? `${date}, ${time} session, Token #${booking.token_number}`
    : `${date} at ${time}`
}

module.exports = { formatReminderWhen }
