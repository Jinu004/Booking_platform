// Checks formatReminderWhen (the reminder's time text). No database, network or messages.
// Run: node scripts/test-reminder-format.js
const assert = require('assert')
const { types } = require('pg')
const { formatReminderWhen } = require('../src/modules/notification/reminder.format')

const NOW = new Date('2026-12-03T06:00:00Z')
const pgDate = types.getTypeParser(1082) // the parser the app uses for DATE columns

let passed = 0
let failed = 0
function check(name, booking, expected, now = NOW) {
  try {
    const actual = formatReminderWhen(booking, now)
    assert.strictEqual(actual, expected)
    passed++
    console.log(`ok    ${name} -> "${actual}"`)
  } catch (err) {
    failed++
    console.log(`FAIL  ${name}: expected "${expected}", got "${err.actual ?? err.message}"`)
  }
}

const appt = (slot_time, extra = {}) => ({ booking_date: '2026-12-04', slot_time, booking_type: 'appointment', token_number: null, ...extra })
const token = (slot_time, token_number) => ({ booking_date: '2026-12-04', slot_time, booking_type: 'normal', token_number })

check('appointment 15:30:00', appt('15:30:00'), 'Fri 4 Dec at 3:30 PM')
check('appointment 09:05', appt('09:05'), 'Fri 4 Dec at 9:05 AM')
check('midnight', appt('00:00'), 'Fri 4 Dec at 12:00 AM')
check('noon', appt('12:00:00'), 'Fri 4 Dec at 12:00 PM')
check('procedure with a time', appt('16:00', { booking_type: 'procedure' }), 'Fri 4 Dec at 4:00 PM')
check('no time, no token', appt(null), 'Fri 4 Dec')
check('empty time, no token', appt(''), 'Fri 4 Dec')
check('token with session', token('09:00:00', 3), 'Fri 4 Dec, 9:00 AM session, Token #3')
check('token without a session time', token(null, 3), 'Fri 4 Dec, Token #3')
check('session without a token number', token('09:00:00', null), 'Fri 4 Dec at 9:00 AM')
check('unparsable time', appt('soon'), 'Fri 4 Dec')
check('out-of-range time', appt('25:00'), 'Fri 4 Dec')
check('different year', appt('10:00', { booking_date: '2027-03-15' }), 'Mon 15 Mar 2027 at 10:00 AM')
check('end of a month', appt(null, { booking_date: '2026-11-30' }), 'Mon 30 Nov')
check('end of the year', appt(null, { booking_date: '2026-12-31' }), 'Thu 31 Dec')
check('start of next year', appt(null, { booking_date: '2027-01-01' }), 'Fri 1 Jan 2027')
check('current year is the IST year', appt(null, { booking_date: '2027-01-01' }), 'Fri 1 Jan', new Date('2026-12-31T19:00:00Z'))
check('date as a string', appt('15:30'), 'Fri 4 Dec at 3:30 PM')
check('date as a JS Date (local midnight)', appt('15:30', { booking_date: new Date(2026, 11, 4) }), 'Fri 4 Dec at 3:30 PM')
check('date from the pg DATE parser', appt('15:30', { booking_date: pgDate('2026-12-04') }), 'Fri 4 Dec at 3:30 PM')
check('pg DATE at year end', appt(null, { booking_date: pgDate('2026-12-31') }), 'Thu 31 Dec')
check('unreadable date', appt('15:30', { booking_date: null }), 'today')

// The offset shows the timezone really in effect, not just the variable
console.log(`\nTZ=${process.env.TZ || '(not set)'} offsetMinutes=${new Date(2026, 11, 4).getTimezoneOffset()}: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
