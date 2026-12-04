// Checks decideReminders (reminder.candidates.js) with made-up rows. No database, network or messages.
// Run: node scripts/test-reminder-decide.js
const assert = require('assert')

// The phone check lives in campaign.service, which imports the database and the logger. Both are replaced here, before anything
// loads them, so the REAL phone rules run with no connection and no .env.
const refuse = () => { throw new Error('this test must not touch the database') }
function stub(request, exports) {
  const file = require.resolve(request)
  require.cache[file] = { id: file, filename: file, loaded: true, exports }
}
stub('../src/config/database', { query: refuse, connect: refuse })
stub('../src/utils/logger', { info() {}, warn() {}, error() {}, debug() {} })

const { decideReminders } = require('../src/modules/notification/reminder.candidates')
const loadedAtImport = Object.keys(require.cache).some((file) => file.endsWith('campaign.service.js'))

let passed = 0
let failed = 0
// Names and decisions only are printed: never a row, so no phone value can reach the output
function run(name, fn) {
  try {
    fn()
    passed++
    console.log(`ok    ${name}`)
  } catch (err) {
    failed++
    console.log(`FAIL  ${name}: ${err.code === 'ERR_ASSERTION' ? 'unexpected result' : err.name}`)
  }
}

const NOW = new Date('2026-12-05T08:30:00Z') // 14:00 IST
// Obviously fake numbers
const GOOD = '+919000000001'
const BAD = {
  'too short': '+9190001',
  'too long': '+9190000000000000001',
  'all one digit': '+111111111111',
  'ten repeated digits': '+919999999999',
  'counting up': '+12345678901',
  'missing': null,
  'empty': ''
}
const row = (over = {}) => ({
  booking_date: '2026-12-05', slot_time: '15:30', booking_type: 'appointment', source: 'whatsapp', status: 'confirmed',
  arrived: false, created_at_utc: '2026-12-03T06:00:00Z', phone: GOOD, ...over
})
const decide = (over, now = NOW) => decideReminders([row(over)], now)[0].decision
const is = (name, decision, action, reason) => run(name, () => assert.deepStrictEqual([decision.action, decision.reason], [action, reason]))

run('importing the candidates file does not load the campaign or database code', () => assert.strictEqual(loadedAtImport, false))

is('valid phone: due booking sends', decide({}), 'send', 'due')
is('valid phone: early booking waits', decide({}, new Date('2026-12-05T06:00:00Z')), 'wait', 'not_yet')
is('valid phone: cancelled keeps status', decide({ status: 'cancelled' }), 'skip', 'status')
for (const [label, phone] of Object.entries(BAD)) {
  is(`phone ${label}: due booking is bad_phone`, decide({ phone }), 'skip', 'bad_phone')
}
is('bad phone on a waiting booking is bad_phone', decide({ phone: BAD['too short'] }, new Date('2026-12-05T06:00:00Z')), 'skip', 'bad_phone')
run('bad_phone keeps the due time', () => assert.strictEqual(decide({ phone: BAD['too short'] }).dueAtIst, '2026-12-05 13:30'))

for (const [name, over, reason] of [
  ['cancelled', { status: 'cancelled' }, 'status'],
  ['arrived', { arrived: true }, 'arrived'],
  ['same-day walkin', { source: 'walkin', created_at_utc: '2026-12-05T04:00:00Z' }, 'walkin'],
  ['unreadable date', { booking_date: 'not-a-date' }, 'bad_date']
]) {
  is(`bad phone, ${name}: keeps ${reason}`, decide({ ...over, phone: BAD['too short'] }), 'skip', reason)
}

is('unreadable booking date gives bad_date', decide({ booking_date: '2026-02-30' }), 'skip', 'bad_date')
is('created_at_utc reaches the rules: earlier-day walkin sends', decide({ source: 'walkin' }), 'send', 'due')
is('walkin without created_at_utc skips', decide({ source: 'walkin', created_at_utc: null }), 'skip', 'walkin')

run('same number of rows out, same order, input unchanged', () => {
  const input = [row(), row({ status: 'noshow' }), row({ phone: BAD.empty }), row({ booking_date: 'x' })]
  const output = decideReminders(input, NOW)
  assert.strictEqual(output.length, input.length)
  assert.deepStrictEqual(output.map((r) => r.decision.reason), ['due', 'status', 'bad_phone', 'bad_date'])
  assert.ok(input.every((r) => !('decision' in r)))
})
run('no rows in, no rows out', () => assert.deepStrictEqual(decideReminders([], NOW), []))
run('the real database module and pg were never loaded', () => assert.ok(!Object.keys(require.cache).some((file) => /node_modules[\\/]pg[\\/]/.test(file))))

console.log(`\nTZ=${process.env.TZ || '(not set)'} offsetMinutes=${new Date(2026, 11, 4).getTimezoneOffset()}: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
