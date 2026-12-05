// Checks the reminder due-time rules (reminder.due.js). No database, network or messages.
// Run: node scripts/test-reminder-due.js
const assert = require('assert')
const { computeReminderDue, istDates } = require('../src/modules/notification/reminder.due')

const DAY = '2026-12-10'
const PREV = '2026-12-09'
// An IST date and time as the real moment in UTC
const ist = (date, time) => new Date(`${date}T${time.length === 5 ? `${time}:00` : time}+05:30`)

let passed = 0
let failed = 0
function run(name, fn) {
  try {
    fn()
    passed++
    console.log(`ok    ${name}`)
  } catch (err) {
    failed++
    console.log(`FAIL  ${name}: ${JSON.stringify(err.actual)} expected ${JSON.stringify(err.expected)}`)
  }
}

const decide = (nowDate, nowTime, over = {}) => computeReminderDue({
  booking_date: DAY, slot_time: '15:00', booking_type: 'appointment', source: 'whatsapp', status: 'confirmed', arrived: false,
  now: ist(nowDate, nowTime), ...over
})
const expect = (name, decision, action, reason, dueAtIst) => run(name, () => {
  const wanted = dueAtIst === undefined ? { action, reason } : { action, reason, dueAtIst }
  const got = dueAtIst === undefined ? { action: decision.action, reason: decision.reason } : decision
  assert.deepStrictEqual(got, wanted)
})
const dueOf = (slot_time, booking_type = 'appointment') => decide('2026-12-01', '12:00', { slot_time, booking_type }).dueAtIst
const due = (name, actual, wanted) => run(name, () => assert.strictEqual(actual, wanted))

// Due times
due('appointment 09:00 -> 18:00 the day before', dueOf('09:00'), `${PREV} 18:00`)
due('appointment 09:59 -> 18:00 the day before', dueOf('09:59'), `${PREV} 18:00`)
due('appointment 10:00 -> 08:00 same day', dueOf('10:00'), `${DAY} 08:00`)
due('appointment 15:30 -> 13:30', dueOf('15:30'), `${DAY} 13:30`)
due('procedure 09:00 -> evening before', dueOf('09:00', 'procedure'), `${PREV} 18:00`)
due('token 08:00 -> 07:00 (clamp)', dueOf('08:00', 'normal'), `${DAY} 07:00`)
due('token 09:00 -> 07:00', dueOf('09:00', 'normal'), `${DAY} 07:00`)
due('token 11:00 -> 09:00', dueOf('11:00', 'normal'), `${DAY} 09:00`)
for (const type of ['normal', 'appointment', 'procedure']) {
  due(`${type} with no time -> 08:00 same day`, dueOf(null, type), `${DAY} 08:00`)
  due(`${type} with empty time -> 08:00 same day`, dueOf('', type), `${DAY} 08:00`)
}
due("'09:00:00' behaves like '09:00'", dueOf('09:00:00'), dueOf('09:00'))
due("token '11:00:00' behaves like '11:00'", dueOf('11:00:00', 'normal'), dueOf('11:00', 'normal'))
for (const [label, value] of [['garbage', 'soonish'], ['out-of-range', '25:00'], ['half', '9']]) {
  expect(`${label} time is skipped as bad_time`, decide(DAY, '12:00', { slot_time: value }), 'skip', 'bad_time', null)
}
expect('a blank time still means no time', decide(DAY, '12:00', { slot_time: '   ' }), 'send', 'due', `${DAY} 08:00`)
expect('status is checked before bad_time', decide(DAY, '12:00', { status: 'cancelled', slot_time: 'soonish' }), 'skip', 'status')

// Late bookings
expect('slot 15:00 at 14:20 sends', decide(DAY, '14:20'), 'send', 'due', `${DAY} 13:00`)
expect('slot 15:00 at 14:40 is too close', decide(DAY, '14:40'), 'skip', 'too_close_or_past')
expect('exactly 30 minutes away sends', decide(DAY, '14:30'), 'send', 'due')
expect('one second under 30 minutes skips', decide(DAY, '14:30:01'), 'skip', 'too_close_or_past')
expect('slot already started skips', decide(DAY, '15:10'), 'skip', 'too_close_or_past')

// Quiet hours and window edges
const nine = { slot_time: '09:00' }
expect('22:00, tomorrow 09:00 waits for quiet hours', decide(PREV, '22:00', nine), 'wait', 'quiet_hours')
expect('exactly 21:00 waits', decide(PREV, '21:00', nine), 'wait', 'quiet_hours')
expect('20:59 sends', decide(PREV, '20:59', nine), 'send', 'due')
expect('07:05 with 09:00 today sends', decide(DAY, '07:05', nine), 'send', 'due')
expect('exactly 07:00 with 09:00 today sends', decide(DAY, '07:00', nine), 'send', 'due')
expect('06:59 waits for quiet hours', decide(DAY, '06:59', nine), 'wait', 'quiet_hours')
expect('07:00 with 07:15 today is too close', decide(DAY, '07:00', { slot_time: '07:15' }), 'skip', 'too_close_or_past')
expect('quiet hours, slot already too close: skip, not wait', decide(DAY, '06:50', { slot_time: '07:00' }), 'skip', 'too_close_or_past')

// Not yet
expect('before due waits', decide(DAY, '12:59'), 'wait', 'not_yet', `${DAY} 13:00`)
expect('exactly at due sends', decide(DAY, '13:00'), 'send', 'due')
expect('before due inside quiet hours is not_yet', decide(PREV, '23:00'), 'wait', 'not_yet')

// Skips
for (const status of ['cancelled', 'completed', 'noshow']) {
  expect(`status ${status} skips`, decide(DAY, '13:30', { status }), 'skip', 'status', null)
}
expect('pending is sendable', decide(DAY, '13:30', { status: 'pending' }), 'send', 'due')
expect('walkin skips', decide(DAY, '13:30', { source: 'walkin' }), 'skip', 'walkin', null)
expect('arrived skips', decide(DAY, '13:30', { arrived: true }), 'skip', 'arrived', null)
expect('status is checked before walkin', decide(DAY, '13:30', { status: 'cancelled', source: 'walkin' }), 'skip', 'status')
expect('past date skips', decide('2026-12-11', '09:00'), 'skip', 'past_date')
expect('unreadable booking date skips', decide(DAY, '13:30', { booking_date: '2026-13-40' }), 'skip', 'bad_date', null)

// Walk-ins: skipped only when created on the same IST day as the visit
const walkin = (nowUtc, createdAtUtc, over = {}) => computeReminderDue({
  booking_date: '2026-12-05', slot_time: '15:30', booking_type: 'appointment', source: 'walkin', status: 'confirmed', arrived: false,
  createdAtUtc, now: new Date(nowUtc), ...over
})
expect('walkin created the same IST day skips', walkin('2026-12-05T08:30:00Z', '2026-12-05T04:00:00Z'), 'skip', 'walkin', null)
expect('walkin from an earlier day: 11:30 IST waits', walkin('2026-12-05T06:00:00Z', '2026-12-03T06:00:00Z'), 'wait', 'not_yet', '2026-12-05 13:30')
expect('walkin from an earlier day: 14:00 IST sends', walkin('2026-12-05T08:30:00Z', '2026-12-03T06:00:00Z'), 'send', 'due', '2026-12-05 13:30')
expect('created 00:30 IST on the day (previous UTC day) skips', walkin('2026-12-05T08:30:00Z', '2026-12-04T19:00:00Z'), 'skip', 'walkin')
expect('created 22:30 IST the evening before follows the rules', walkin('2026-12-05T08:30:00Z', '2026-12-04T17:00:00Z'), 'send', 'due')
expect('created exactly at IST midnight counts as the visit day', walkin('2026-12-05T08:30:00Z', '2026-12-04T18:30:00Z'), 'skip', 'walkin')
expect('a Date object works too', walkin('2026-12-05T08:30:00Z', new Date('2026-12-03T06:00:00Z')), 'send', 'due')
for (const [label, value] of [['missing', undefined], ['null', null], ['garbage', 'yesterday'], ['without Z', '2026-12-03T06:00:00'], ['impossible', '2026-13-40T06:00:00Z'], ['an invalid Date', new Date('nope')]]) {
  expect(`walkin with created_at ${label} skips`, walkin('2026-12-05T08:30:00Z', value), 'skip', 'walkin')
}
for (const source of ['whatsapp', 'dashboard']) {
  expect(`${source} created the same day is not skipped for that`, walkin('2026-12-05T08:30:00Z', '2026-12-05T04:00:00Z', { source }), 'send', 'due')
}
expect('cancelled earlier-day walkin still skips on status', walkin('2026-12-05T08:30:00Z', '2026-12-03T06:00:00Z', { status: 'cancelled' }), 'skip', 'status')
expect('arrived earlier-day walkin skips as arrived', walkin('2026-12-05T08:30:00Z', '2026-12-03T06:00:00Z', { arrived: true }), 'skip', 'arrived')
expect('walkin is checked before arrived', walkin('2026-12-05T08:30:00Z', '2026-12-05T04:00:00Z', { arrived: true }), 'skip', 'walkin')

// No time
const none = { slot_time: null }
expect('no time at 12:00 sends', decide(DAY, '12:00', none), 'send', 'due', `${DAY} 08:00`)
expect('no time at exactly 18:00 sends', decide(DAY, '18:00', none), 'send', 'due')
expect('no time at 18:30 is too late', decide(DAY, '18:30', none), 'skip', 'no_time_too_late')
expect('no time before 08:00 waits', decide(DAY, '07:30', none), 'wait', 'not_yet')

// Dates
run('19:00 UTC on 3 Dec is already 4 Dec in IST', () => {
  assert.deepStrictEqual(istDates(new Date('2026-12-03T19:00:00Z')), { today: '2026-12-04', tomorrow: '2026-12-05' })
})
run('year end', () => {
  assert.deepStrictEqual(istDates(new Date('2026-12-31T12:00:00Z')), { today: '2026-12-31', tomorrow: '2027-01-01' })
})
due('evening before 1 Jan is 31 Dec', decide('2026-12-01', '12:00', { booking_date: '2027-01-01', slot_time: '09:00' }).dueAtIst, '2026-12-31 18:00')

// The offset shows the timezone really in effect, not just the variable
console.log(`\nTZ=${process.env.TZ || '(not set)'} offsetMinutes=${new Date(2026, 11, 4).getTimezoneOffset()}: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
