// Test of the free appointment times (getAvailableSlots in clinic.model.js) and of the 5-120 limit on the consultation time
// (createDoctor / updateDoctor in clinic.controller.js).
// Plain Node with the built-in assert module. No database, no Redis, no Meta, no Gemini, no network. Run:
//   node scripts/test-appointment-slots.js   (from the backend folder; also run it with TZ=Asia/Kolkata and TZ=America/Los_Angeles)
//
// How the real database is kept out: BEFORE the clinic model and controller are loaded, the module cache is filled with stand-ins for
// config/database (a pool whose query() answers only from the fake below and throws on anything else, and whose connect() always
// throws), config/redis and dotenv (so no .env file is read and no connection is opened). The environment variables the config
// loader insists on are set to dummy values here.
//
// GOLDEN holds the exact lists the code returned BEFORE the change for doctors of 0, 5, 6, 7, 10, 12, 15, 16, 17, 18 and 19 minutes,
// and for token mode and procedure requests. They prove those cases did not change.
// DUMP_GOLDEN=1 prints the current answers for those cases instead of testing (used once, against the old code).

const assert = require('assert');
const path = require('path');

process.env.PORT = '3001';
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgres://fake:fake@127.0.0.1:1/fake';
process.env.REDIS_URL = 'redis://127.0.0.1:1';
process.env.JWT_SECRET = 'test-only-secret';

// ---- stand-ins, put in the module cache before anything is loaded
const fakeState = { handler: null, queries: 0 };
function stub(relativePath, exportsValue) {
  const file = require.resolve(path.join(__dirname, relativePath));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsValue, children: [], paths: [] };
}
const stubPool = {
  query: async (sql, params) => {
    fakeState.queries += 1;
    if (!fakeState.handler) throw new Error('REAL DATABASE TOUCHED: a query ran with no fake handler');
    const answer = fakeState.handler(String(sql), params || []);
    if (answer === undefined) throw new Error(`REAL DATABASE TOUCHED: the fake does not know this query: ${String(sql).slice(0, 80)}`);
    return answer;
  },
  connect: async () => { throw new Error('REAL DATABASE TOUCHED: connect() was called'); },
  on: () => stubPool,
  end: async () => {}
};
stub('../src/config/database.js', stubPool);
stub('../src/config/redis.js', { isReady: false, get: async () => null, set: async () => null, on: () => {} });
// The e-mail module builds a Resend client at load time and would need an API key: a stand-in that refuses to send
stub('../src/utils/email.js', new Proxy({}, { get: () => async () => { throw new Error('REAL E-MAIL TOUCHED: the test must not send e-mail'); } }));
const dotenvFile = require.resolve('dotenv');
require.cache[dotenvFile] = { id: dotenvFile, filename: dotenvFile, loaded: true, exports: { config: () => ({}) }, children: [], paths: [] };

const ClinicModel = require('../src/modules/industries/clinic/clinic.model');
const ClinicController = require('../src/modules/industries/clinic/clinic.controller');

// ---- the fake day
const DATE = '2031-03-03'; // far in the future: the "now" cut-off does not apply unless a test passes a fixed now
const T = 'tenant-1';
const D = 'doctor-1';
const weekly = (...pairs) => pairs.map(([start_time, end_time]) => ({ start_time, end_time }));
const appt = (slot_time, end_time) => ({ slot_time, end_time, booking_type: 'appointment' });
const proc = (slot_time, end_time) => ({ slot_time, end_time, booking_type: 'procedure' });
const normal = (slot_time) => ({ slot_time, end_time: null, booking_type: 'normal' });

// fixture: { mode: 'appointment'|'token', mins, schedules: [{start_time,end_time}], overrides: sessions|null, bookings: [...] }
function useFixture(fx) {
  fakeState.handler = (sql) => {
    if (sql.includes('FROM schedule_overrides')) return { rows: fx.overrides ? [{ sessions: fx.overrides }] : [] };
    if (sql.includes('FROM doctor_schedules')) return { rows: fx.schedules }; // the same rows for any weekday: the test does not depend on the process timezone
    if (sql.includes('FROM tenant_configs')) return { rows: [{ value: fx.mode }] };
    if (sql.includes('FROM bookings b JOIN clinic_doctors')) {
      const timeBased = sql.includes("booking_type IN ('procedure', 'appointment')");
      const rows = (fx.bookings || [])
        .filter((b) => !timeBased || b.booking_type === 'procedure' || b.booking_type === 'appointment')
        .map((b) => ({ ...b, avg_consultation_minutes: fx.mins }))
        .sort((a, b) => a.slot_time.localeCompare(b.slot_time));
      return { rows };
    }
    return undefined;
  };
}

// Free times for a doctor of `mins` minutes, the way the WhatsApp flow and the dashboard ask for a normal visit
async function visitTimes(fx, now) {
  useFixture({ mode: 'appointment', ...fx });
  const visit = ClinicModel.getVisitLengthMinutes(fx.mins);
  return ClinicModel.getAvailableSlots(stubPool, T, D, fx.date || DATE, visit, true, now);
}

const SCENARIOS = {
  empty: { schedules: weekly(['09:00:00', '12:00:00']), bookings: [] },
  one: { schedules: weekly(['09:00:00', '12:00:00']), bookings: [appt('10:00', '10:20')] },
  noend: { schedules: weekly(['09:00:00', '12:00:00']), bookings: [{ slot_time: '10:00', end_time: null, booking_type: 'appointment' }] },
  two: { schedules: weekly(['09:00:00', '11:00:00'], ['14:00:00', '16:30:00']), bookings: [appt('14:10', '14:25')] }
};
const OLD_DOCTORS = [0, 5, 6, 7, 10, 12, 15, 16, 17, 18, 19];

// Token mode and procedure requests (visitSlots false)
const OTHER_CASES = [];
for (const duration of [15, 20, 30, 45]) {
  OTHER_CASES.push({ key: `token|${duration}`, fx: { mode: 'token', mins: 10, schedules: weekly(['09:00:00', '12:00:00']), bookings: [normal('10:00')] }, duration });
  OTHER_CASES.push({ key: `token_empty|${duration}`, fx: { mode: 'token', mins: 10, schedules: weekly(['09:00:00', '12:00:00']), bookings: [] }, duration });
}
for (const duration of [20, 30, 45, 60]) {
  OTHER_CASES.push({ key: `procedure|${duration}`, fx: { mode: 'appointment', mins: 30, schedules: weekly(['09:00:00', '12:00:00']), bookings: [appt('10:00', '10:30'), proc('11:00', '11:20')] }, duration });
  OTHER_CASES.push({ key: `procedure_empty|${duration}`, fx: { mode: 'appointment', mins: 30, schedules: weekly(['09:00:00', '12:00:00']), bookings: [] }, duration });
}

async function currentAnswers() {
  const out = {};
  for (const mins of OLD_DOCTORS) {
    for (const [name, sc] of Object.entries(SCENARIOS)) out[`${mins}|${name}`] = await visitTimes({ mins, ...sc });
  }
  for (const c of OTHER_CASES) {
    useFixture(c.fx);
    out[c.key] = await ClinicModel.getAvailableSlots(stubPool, T, D, DATE, c.duration, false);
  }
  return out;
}

// ---- GOLDEN: the answers of the code before the change
const GOLDEN = {
  '0|empty': ['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '10:45', '11:00', '11:15', '11:30', '11:45'],
  '0|one': ['09:00', '09:15', '09:30', '09:45', '10:30', '10:45', '11:00', '11:15', '11:30', '11:45'],
  '0|noend': ['09:00', '09:15', '09:30', '09:45', '10:15', '10:30', '10:45', '11:00', '11:15', '11:30', '11:45'],
  '0|two': ['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '10:45', '14:30', '14:45', '15:00', '15:15', '15:30', '15:45', '16:00', '16:15'],
  '5|empty': ['09:00', '09:05', '09:10', '09:15', '09:20', '09:25', '09:30', '09:35', '09:40', '09:45', '09:50', '09:55', '10:00', '10:05', '10:10', '10:15', '10:20', '10:25', '10:30', '10:35', '10:40', '10:45', '10:50', '10:55', '11:00', '11:05', '11:10', '11:15', '11:20', '11:25', '11:30', '11:35', '11:40', '11:45', '11:50', '11:55'],
  '5|one': ['09:00', '09:05', '09:10', '09:15', '09:20', '09:25', '09:30', '09:35', '09:40', '09:45', '09:50', '09:55', '10:20', '10:25', '10:30', '10:35', '10:40', '10:45', '10:50', '10:55', '11:00', '11:05', '11:10', '11:15', '11:20', '11:25', '11:30', '11:35', '11:40', '11:45', '11:50', '11:55'],
  '5|noend': ['09:00', '09:05', '09:10', '09:15', '09:20', '09:25', '09:30', '09:35', '09:40', '09:45', '09:50', '09:55', '10:05', '10:10', '10:15', '10:20', '10:25', '10:30', '10:35', '10:40', '10:45', '10:50', '10:55', '11:00', '11:05', '11:10', '11:15', '11:20', '11:25', '11:30', '11:35', '11:40', '11:45', '11:50', '11:55'],
  '5|two': ['09:00', '09:05', '09:10', '09:15', '09:20', '09:25', '09:30', '09:35', '09:40', '09:45', '09:50', '09:55', '10:00', '10:05', '10:10', '10:15', '10:20', '10:25', '10:30', '10:35', '10:40', '10:45', '10:50', '10:55', '14:00', '14:05', '14:25', '14:30', '14:35', '14:40', '14:45', '14:50', '14:55', '15:00', '15:05', '15:10', '15:15', '15:20', '15:25', '15:30', '15:35', '15:40', '15:45', '15:50', '15:55', '16:00', '16:05', '16:10', '16:15', '16:20', '16:25'],
  '6|empty': ['09:00', '09:06', '09:12', '09:18', '09:24', '09:30', '09:36', '09:42', '09:48', '09:54', '10:00', '10:06', '10:12', '10:18', '10:24', '10:30', '10:36', '10:42', '10:48', '10:54', '11:00', '11:06', '11:12', '11:18', '11:24', '11:30', '11:36', '11:42', '11:48', '11:54'],
  '6|one': ['09:00', '09:06', '09:12', '09:18', '09:24', '09:30', '09:36', '09:42', '09:48', '09:54', '10:24', '10:30', '10:36', '10:42', '10:48', '10:54', '11:00', '11:06', '11:12', '11:18', '11:24', '11:30', '11:36', '11:42', '11:48', '11:54'],
  '6|noend': ['09:00', '09:06', '09:12', '09:18', '09:24', '09:30', '09:36', '09:42', '09:48', '09:54', '10:06', '10:12', '10:18', '10:24', '10:30', '10:36', '10:42', '10:48', '10:54', '11:00', '11:06', '11:12', '11:18', '11:24', '11:30', '11:36', '11:42', '11:48', '11:54'],
  '6|two': ['09:00', '09:06', '09:12', '09:18', '09:24', '09:30', '09:36', '09:42', '09:48', '09:54', '10:00', '10:06', '10:12', '10:18', '10:24', '10:30', '10:36', '10:42', '10:48', '10:54', '14:00', '14:30', '14:36', '14:42', '14:48', '14:54', '15:00', '15:06', '15:12', '15:18', '15:24', '15:30', '15:36', '15:42', '15:48', '15:54', '16:00', '16:06', '16:12', '16:18', '16:24'],
  '7|empty': ['09:00', '09:05', '09:10', '09:15', '09:20', '09:25', '09:30', '09:35', '09:40', '09:45', '09:50', '09:55', '10:00', '10:05', '10:10', '10:15', '10:20', '10:25', '10:30', '10:35', '10:40', '10:45', '10:50', '10:55', '11:00', '11:05', '11:10', '11:15', '11:20', '11:25', '11:30', '11:35', '11:40', '11:45', '11:50'],
  '7|one': ['09:00', '09:05', '09:10', '09:15', '09:20', '09:25', '09:30', '09:35', '09:40', '09:45', '09:50', '10:20', '10:25', '10:30', '10:35', '10:40', '10:45', '10:50', '10:55', '11:00', '11:05', '11:10', '11:15', '11:20', '11:25', '11:30', '11:35', '11:40', '11:45', '11:50'],
  '7|noend': ['09:00', '09:05', '09:10', '09:15', '09:20', '09:25', '09:30', '09:35', '09:40', '09:45', '09:50', '10:10', '10:15', '10:20', '10:25', '10:30', '10:35', '10:40', '10:45', '10:50', '10:55', '11:00', '11:05', '11:10', '11:15', '11:20', '11:25', '11:30', '11:35', '11:40', '11:45', '11:50'],
  '7|two': ['09:00', '09:05', '09:10', '09:15', '09:20', '09:25', '09:30', '09:35', '09:40', '09:45', '09:50', '09:55', '10:00', '10:05', '10:10', '10:15', '10:20', '10:25', '10:30', '10:35', '10:40', '10:45', '10:50', '14:00', '14:25', '14:30', '14:35', '14:40', '14:45', '14:50', '14:55', '15:00', '15:05', '15:10', '15:15', '15:20', '15:25', '15:30', '15:35', '15:40', '15:45', '15:50', '15:55', '16:00', '16:05', '16:10', '16:15', '16:20'],
  '10|empty': ['09:00', '09:10', '09:20', '09:30', '09:40', '09:50', '10:00', '10:10', '10:20', '10:30', '10:40', '10:50', '11:00', '11:10', '11:20', '11:30', '11:40', '11:50'],
  '10|one': ['09:00', '09:10', '09:20', '09:30', '09:40', '09:50', '10:20', '10:30', '10:40', '10:50', '11:00', '11:10', '11:20', '11:30', '11:40', '11:50'],
  '10|noend': ['09:00', '09:10', '09:20', '09:30', '09:40', '09:50', '10:10', '10:20', '10:30', '10:40', '10:50', '11:00', '11:10', '11:20', '11:30', '11:40', '11:50'],
  '10|two': ['09:00', '09:10', '09:20', '09:30', '09:40', '09:50', '10:00', '10:10', '10:20', '10:30', '10:40', '10:50', '14:00', '14:30', '14:40', '14:50', '15:00', '15:10', '15:20', '15:30', '15:40', '15:50', '16:00', '16:10', '16:20'],
  '12|empty': ['09:00', '09:12', '09:24', '09:36', '09:48', '10:00', '10:12', '10:24', '10:36', '10:48', '11:00', '11:12', '11:24', '11:36', '11:48'],
  '12|one': ['09:00', '09:12', '09:24', '09:36', '09:48', '10:24', '10:36', '10:48', '11:00', '11:12', '11:24', '11:36', '11:48'],
  '12|noend': ['09:00', '09:12', '09:24', '09:36', '09:48', '10:12', '10:24', '10:36', '10:48', '11:00', '11:12', '11:24', '11:36', '11:48'],
  '12|two': ['09:00', '09:12', '09:24', '09:36', '09:48', '10:00', '10:12', '10:24', '10:36', '10:48', '14:36', '14:48', '15:00', '15:12', '15:24', '15:36', '15:48', '16:00', '16:12'],
  '15|empty': ['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '10:45', '11:00', '11:15', '11:30', '11:45'],
  '15|one': ['09:00', '09:15', '09:30', '09:45', '10:30', '10:45', '11:00', '11:15', '11:30', '11:45'],
  '15|noend': ['09:00', '09:15', '09:30', '09:45', '10:15', '10:30', '10:45', '11:00', '11:15', '11:30', '11:45'],
  '15|two': ['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '10:45', '14:30', '14:45', '15:00', '15:15', '15:30', '15:45', '16:00', '16:15'],
  '16|empty': ['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '10:45', '11:00', '11:15', '11:30'],
  '16|one': ['09:00', '09:15', '09:30', '10:30', '10:45', '11:00', '11:15', '11:30'],
  '16|noend': ['09:00', '09:15', '09:30', '10:30', '10:45', '11:00', '11:15', '11:30'],
  '16|two': ['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '14:30', '14:45', '15:00', '15:15', '15:30', '15:45', '16:00'],
  '17|empty': ['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '10:45', '11:00', '11:15', '11:30'],
  '17|one': ['09:00', '09:15', '09:30', '10:30', '10:45', '11:00', '11:15', '11:30'],
  '17|noend': ['09:00', '09:15', '09:30', '10:30', '10:45', '11:00', '11:15', '11:30'],
  '17|two': ['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '14:30', '14:45', '15:00', '15:15', '15:30', '15:45', '16:00'],
  '18|empty': ['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '10:45', '11:00', '11:15', '11:30'],
  '18|one': ['09:00', '09:15', '09:30', '10:30', '10:45', '11:00', '11:15', '11:30'],
  '18|noend': ['09:00', '09:15', '09:30', '10:30', '10:45', '11:00', '11:15', '11:30'],
  '18|two': ['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '14:30', '14:45', '15:00', '15:15', '15:30', '15:45', '16:00'],
  '19|empty': ['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '10:45', '11:00', '11:15', '11:30'],
  '19|one': ['09:00', '09:15', '09:30', '10:30', '10:45', '11:00', '11:15', '11:30'],
  '19|noend': ['09:00', '09:15', '09:30', '10:30', '10:45', '11:00', '11:15', '11:30'],
  '19|two': ['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '14:30', '14:45', '15:00', '15:15', '15:30', '15:45', '16:00'],
  'token|15': ['09:00', '09:15', '09:30', '09:45', '10:15', '10:30', '10:45', '11:00', '11:15', '11:30', '11:45'],
  'token_empty|15': ['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '10:45', '11:00', '11:15', '11:30', '11:45'],
  'token|20': ['09:00', '09:15', '09:30', '10:15', '10:30', '10:45', '11:00', '11:15', '11:30'],
  'token_empty|20': ['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '10:45', '11:00', '11:15', '11:30'],
  'token|30': ['09:00', '09:15', '09:30', '10:15', '10:30', '10:45', '11:00', '11:15', '11:30'],
  'token_empty|30': ['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '10:45', '11:00', '11:15', '11:30'],
  'token|45': ['09:00', '09:15', '10:15', '10:30', '10:45', '11:00', '11:15'],
  'token_empty|45': ['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '10:45', '11:00', '11:15'],
  'procedure|20': ['09:00', '09:15', '09:30', '10:30', '11:30'],
  'procedure_empty|20': ['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '10:45', '11:00', '11:15', '11:30'],
  'procedure|30': ['09:00', '09:15', '09:30', '10:30', '11:30'],
  'procedure_empty|30': ['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '10:45', '11:00', '11:15', '11:30'],
  'procedure|45': ['09:00', '09:15'],
  'procedure_empty|45': ['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '10:45', '11:00', '11:15'],
  'procedure|60': ['09:00'],
  'procedure_empty|60': ['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '10:45', '11:00']
};

// ---- a tiny runner
const results = [];
function test(name, fn) { results.push({ name, fn }); }

// The same busy rule as assertNoOverlap for time-based bookings: [start, end) overlaps when start < newEnd and end > newStart
const mins = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
function overlaps(bookings, startMin, endMin) {
  return bookings.some((b) => (b.booking_type === 'appointment' || b.booking_type === 'procedure') && b.end_time
    && mins(b.slot_time) < endMin && mins(b.end_time) > startMin);
}

// ---------------------------------------------------------------------------------------------------------------------------
// the tests
// ---------------------------------------------------------------------------------------------------------------------------
const EMPTY = SCENARIOS.empty;

test('old_doctors_unchanged: doctors of 0, 5, 6, 7, 10, 12, 15, 16-19 minutes give exactly the old lists', async () => {
  for (const m of OLD_DOCTORS) {
    for (const [name, sc] of Object.entries(SCENARIOS)) {
      assert.deepStrictEqual(await visitTimes({ mins: m, ...sc }), GOLDEN[`${m}|${name}`], `${m} minutes, scenario ${name}`);
    }
  }
});

test('token_mode_unchanged and procedure_unchanged: still the 15-minute clock grid', async () => {
  for (const c of OTHER_CASES) {
    useFixture(c.fx);
    const got = await ClinicModel.getAvailableSlots(stubPool, T, D, DATE, c.duration, false);
    assert.deepStrictEqual(got, GOLDEN[c.key], c.key);
  }
  // a doctor of 30 minutes asked for with visitSlots false (a procedure request) also keeps the grid
  useFixture({ mode: 'appointment', mins: 30, ...EMPTY });
  const proc30 = await ClinicModel.getAvailableSlots(stubPool, T, D, DATE, 30, false);
  assert.deepStrictEqual(proc30, GOLDEN['procedure_empty|30']);
});

test('step_20_after_9am: booking 9:00-9:20 offers 9:20, 9:40, 10:00 ...', async () => {
  const got = await visitTimes({ mins: 20, schedules: weekly(['09:00:00', '12:00:00']), bookings: [appt('09:00', '09:20')] });
  assert.deepStrictEqual(got, ['09:20', '09:40', '10:00', '10:20', '10:40', '11:00', '11:20', '11:40']);
});

test('step_45_after_9am: booking at 9:00 offers 9:45', async () => {
  const got = await visitTimes({ mins: 45, schedules: weekly(['09:00:00', '12:00:00']), bookings: [appt('09:00', '09:45')] });
  assert.deepStrictEqual(got, ['09:45', '10:30', '11:15']);
});

test('step_20_off_grid_booking: a booking ending at 9:15 offers 9:15, 9:35 (the window start is kept)', async () => {
  const got = await visitTimes({ mins: 20, schedules: weekly(['09:00:00', '12:00:00']), bookings: [appt('09:00', '09:15')] });
  assert.deepStrictEqual(got, ['09:15', '09:35', '09:55', '10:15', '10:35', '10:55', '11:15', '11:35']);
});

test('step_30_and_60: step by the visit length from the session start', async () => {
  assert.deepStrictEqual(await visitTimes({ mins: 30, ...EMPTY }), ['09:00', '09:30', '10:00', '10:30', '11:00', '11:30']);
  assert.deepStrictEqual(await visitTimes({ mins: 60, ...EMPTY }), ['09:00', '10:00', '11:00']);
  assert.deepStrictEqual(await visitTimes({ mins: 20, ...EMPTY }), ['09:00', '09:20', '09:40', '10:00', '10:20', '10:40', '11:00', '11:20', '11:40']);
  assert.deepStrictEqual(await visitTimes({ mins: 45, ...EMPTY }), ['09:00', '09:45', '10:30', '11:15']);
});

test('odd_values: 25, 40 and 90 minutes step by their own visit length', async () => {
  assert.deepStrictEqual(await visitTimes({ mins: 25, ...EMPTY }), ['09:00', '09:25', '09:50', '10:15', '10:40', '11:05', '11:30']);
  assert.deepStrictEqual(await visitTimes({ mins: 40, ...EMPTY }), ['09:00', '09:40', '10:20', '11:00']);
  assert.deepStrictEqual(await visitTimes({ mins: 90, ...EMPTY }), ['09:00', '10:30']);
});

test('visit length 20 is the first value that steps by itself (19 keeps the clock grid); a very long visit gets one time', async () => {
  assert.deepStrictEqual(await visitTimes({ mins: 19, ...EMPTY }), GOLDEN['19|empty']);
  assert.deepStrictEqual((await visitTimes({ mins: 20, ...EMPTY })).slice(0, 3), ['09:00', '09:20', '09:40']);
  assert.deepStrictEqual(await visitTimes({ mins: 150, ...EMPTY }), ['09:00']); // 150 minutes in a 180-minute session: one start time
  assert.deepStrictEqual(await visitTimes({ mins: 200, ...EMPTY }), []); // longer than the session: nothing fits
});

test('now_cutoff: with a fixed now (IST 10:12) nothing at or before now is offered', async () => {
  const now = new Date(Date.UTC(2031, 2, 3, 4, 42)); // 10:12 IST on 2031-03-03
  assert.deepStrictEqual(await visitTimes({ mins: 20, ...EMPTY }, now), ['10:20', '10:40', '11:00', '11:20', '11:40']);
  // exactly on a stepped time: that time is no longer offered (strictly after now)
  const onTheDot = new Date(Date.UTC(2031, 2, 3, 4, 50)); // 10:20 IST
  assert.deepStrictEqual(await visitTimes({ mins: 20, ...EMPTY }, onTheDot), ['10:40', '11:00', '11:20', '11:40']);
  // a short-visit doctor uses the same cut-off on the old grid
  assert.deepStrictEqual(await visitTimes({ mins: 15, ...EMPTY }, now), ['10:15', '10:30', '10:45', '11:00', '11:15', '11:30', '11:45']);
  // another day: the cut-off does not apply
  const otherDay = new Date(Date.UTC(2031, 2, 2, 4, 42));
  assert.deepStrictEqual((await visitTimes({ mins: 20, ...EMPTY }, otherDay))[0], '09:00');
});

test('two_sessions: each session is anchored on its own start', async () => {
  const sc = { schedules: weekly(['09:10:00', '11:00:00'], ['14:05:00', '16:00:00']), bookings: [] };
  assert.deepStrictEqual(await visitTimes({ mins: 45, ...sc }), ['09:10', '09:55', '14:05', '14:50']);
  const sc2 = { schedules: weekly(['09:00:00', '11:00:00'], ['14:00:00', '16:30:00']), bookings: [] };
  assert.deepStrictEqual(await visitTimes({ mins: 30, ...sc2 }),
    ['09:00', '09:30', '10:00', '10:30', '14:00', '14:30', '15:00', '15:30', '16:00']);
});

test('override_day: the override sessions are used; a window starts where a procedure ends', async () => {
  // override day: a procedure 10:00-10:30 already cut the day into two sessions
  const override = [{ start_time: '09:00', end_time: '10:00' }, { start_time: '10:30', end_time: '12:00' }];
  const cut = await visitTimes({ mins: 20, schedules: weekly(['08:00:00', '18:00:00']), overrides: override, bookings: [proc('10:00', '10:30')] });
  assert.deepStrictEqual(cut, ['09:00', '09:20', '09:40', '10:30', '10:50', '11:10', '11:30']);
  // no override: a procedure 9:30-10:10 inside a normal session
  const mid = await visitTimes({ mins: 20, schedules: weekly(['09:00:00', '12:00:00']), bookings: [proc('09:30', '10:10')] });
  assert.deepStrictEqual(mid, ['09:00', '10:10', '10:30', '10:50', '11:10', '11:30']);
});

test('window_too_short: a window shorter than the visit offers nothing', async () => {
  assert.deepStrictEqual(await visitTimes({ mins: 30, schedules: weekly(['09:00:00', '09:20:00']), bookings: [] }), []);
  assert.deepStrictEqual(await visitTimes({ mins: 30, schedules: weekly(['09:00:00', '11:00:00']), bookings: [appt('09:00', '09:50'), appt('10:10', '11:00')] }), []);
  assert.deepStrictEqual(await visitTimes({ mins: 30, schedules: [], bookings: [] }), []);
});

test('every_offered_time_books: each offered time passes the overlap rule and fits a session', async () => {
  const days = [
    { schedules: weekly(['09:00:00', '12:00:00']), bookings: [] },
    { schedules: weekly(['09:00:00', '12:00:00']), bookings: [appt('10:00', '10:20'), appt('10:40', '11:00'), proc('11:10', '11:30')] },
    { schedules: weekly(['09:10:00', '11:00:00'], ['14:05:00', '16:00:00']), bookings: [appt('09:30', '10:00'), appt('15:00', '15:45')] }
  ];
  for (const m of [5, 10, 12, 15, 19, 20, 25, 30, 40, 45, 60, 90]) {
    for (const day of days) {
      const offered = await visitTimes({ mins: m, ...day });
      const visit = ClinicModel.getVisitLengthMinutes(m);
      assert.deepStrictEqual([...offered].sort(), offered, `sorted (${m})`);
      assert.strictEqual(new Set(offered).size, offered.length, `no duplicates (${m})`);
      for (const t of offered) {
        const s = mins(t);
        assert.ok(!overlaps(day.bookings, s, s + visit), `${m} min: ${t} overlaps a booking`);
        assert.ok(day.schedules.some((x) => s >= mins(x.start_time) && s + visit <= mins(x.end_time)), `${m} min: ${t} is outside every session`);
      }
    }
  }
});

test('extra_unchanged: getSlotStepMinutes gives the old answers for 0 to 60 (findNextExtraTime uses it)', async () => {
  const OLD_STEP = (n) => (n >= 15 ? 15 : (n >= 5 && 60 % n === 0 ? n : 5));
  for (let n = 0; n <= 60; n += 1) assert.strictEqual(ClinicModel.getSlotStepMinutes(n), OLD_STEP(n), `getSlotStepMinutes(${n})`);
  assert.strictEqual(ClinicModel.getSlotStepMinutes(undefined), 15);
  assert.strictEqual(ClinicModel.getSlotStepMinutes('abc'), 15);
  const lengths = [[0, 15], [-5, 15], [null, 15], [undefined, 15], ['', 15], [5, 5], [20, 20], ['30', 30]];
  for (const [input, want] of lengths) assert.strictEqual(ClinicModel.getVisitLengthMinutes(input), want, `getVisitLengthMinutes(${input})`);
  assert.strictEqual(typeof ClinicModel.findNextExtraTime, 'function');
});

// ---- the 5-120 limit on the consultation time (controller, fake request and response, fake pool)
const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const DOCTOR_ID = '11111111-1111-4111-8111-111111111111';
const LIMIT_MESSAGE = 'avgConsultationMinutes must be a whole number between 5 and 120';

function fakeRes() {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
}
async function callController(handler, req) {
  const writes = [];
  fakeState.handler = (sql, params) => {
    if (sql.includes('COUNT(*)') && sql.includes('clinic_doctors')) return { rows: [{ n: 0 }] };
    if (sql.includes('INSERT INTO clinic_doctors')) { writes.push(['insert', params]); return { rows: [{ id: DOCTOR_ID, name: 'Dr Test' }] }; }
    if (sql.includes('UPDATE clinic_doctors')) { writes.push(['update', params]); return { rows: [{ id: DOCTOR_ID, name: 'Dr Test' }] }; }
    return undefined;
  };
  const res = fakeRes();
  let nextError = null;
  await handler(req, res, (err) => { nextError = err; });
  assert.strictEqual(nextError, null, `the controller passed an error on: ${nextError && nextError.message}`);
  return { res, writes };
}
const createReq = (body) => ({ tenant: { id: TENANT_ID, plan: 'pro' }, body: { name: 'Dr Test', ...body }, params: {}, staff: { id: 's1', role: 'admin' } });
const updateReq = (body) => ({ tenant: { id: TENANT_ID }, body, params: { id: DOCTOR_ID }, staff: { id: 's1', role: 'admin' } });

test('limit_5_120: createDoctor and updateDoctor accept 5, 120, "20" and a missing value', async () => {
  for (const value of [5, 120, '20', 20, 60]) {
    const c = await callController(ClinicController.createDoctor, createReq({ avgConsultationMinutes: value }));
    assert.strictEqual(c.res.statusCode, 201, `create ${JSON.stringify(value)}`);
    const u = await callController(ClinicController.updateDoctor, updateReq({ avgConsultationMinutes: value }));
    assert.strictEqual(u.res.statusCode, 200, `update ${JSON.stringify(value)}`);
  }
  const c = await callController(ClinicController.createDoctor, createReq({}));
  assert.strictEqual(c.res.statusCode, 201, 'create with no value');
  const u = await callController(ClinicController.updateDoctor, updateReq({ specialization: 'Skin' }));
  assert.strictEqual(u.res.statusCode, 200, 'update with no value');
  // an empty string or null counts as "not given" for the limit check
  for (const value of ['', null]) {
    const cc = await callController(ClinicController.createDoctor, createReq({ avgConsultationMinutes: value }));
    assert.strictEqual(cc.res.statusCode, 201, `create ${JSON.stringify(value)}`);
    const uu = await callController(ClinicController.updateDoctor, updateReq({ avgConsultationMinutes: value }));
    assert.notStrictEqual(uu.res.statusCode, 400, `update ${JSON.stringify(value)} is not refused by the limit`);
  }
});

test('limit_5_120: createDoctor and updateDoctor reject 4, 121, 0, -5, "abc", 7.5 with a 400 and write nothing', async () => {
  for (const value of [4, 121, 0, -5, 'abc', 7.5, '7.5', '4', '121', 1000, true, [20], {}]) {
    const c = await callController(ClinicController.createDoctor, createReq({ avgConsultationMinutes: value }));
    assert.strictEqual(c.res.statusCode, 400, `create ${JSON.stringify(value)}`);
    assert.strictEqual(c.res.body.error, LIMIT_MESSAGE);
    assert.strictEqual(c.writes.length, 0, `create ${JSON.stringify(value)} wrote to the database`);
    const u = await callController(ClinicController.updateDoctor, updateReq({ avgConsultationMinutes: value }));
    assert.strictEqual(u.res.statusCode, 400, `update ${JSON.stringify(value)}`);
    assert.strictEqual(u.res.body.error, LIMIT_MESSAGE);
    assert.strictEqual(u.writes.length, 0, `update ${JSON.stringify(value)} wrote to the database`);
  }
  // the check also comes before the e-mail path (a doctor login), so a bad value is refused there too
  const withEmail = await callController(ClinicController.updateDoctor, updateReq({ avgConsultationMinutes: 4, email: 'doctor@example.com' }));
  assert.strictEqual(withEmail.res.statusCode, 400);
  const createWithEmail = await callController(ClinicController.createDoctor, createReq({ avgConsultationMinutes: 4, email: 'doctor@example.com' }));
  assert.strictEqual(createWithEmail.res.statusCode, 400);
});

test('the test never reached a real database', async () => {
  assert.ok(fakeState.queries > 0, 'the fake pool answered queries');
});

// ---------------------------------------------------------------------------------------------------------------------------

async function main() {
  if (process.env.DUMP_GOLDEN) {
    console.log(JSON.stringify(await currentAnswers(), null, 1));
    process.exit(0);
  }
  let passed = 0;
  let failed = 0;
  for (const t of results) {
    try {
      await t.fn();
      passed += 1;
      console.log(`  ok   ${t.name}`);
    } catch (err) {
      failed += 1;
      console.log(`  FAIL ${t.name}\n       ${String(err && err.message).split('\n').join('\n       ')}`);
    }
  }
  console.log(`\n${passed} passed, ${failed} failed (TZ=${process.env.TZ || 'default'})`);
  process.exit(failed ? 1 : 0);
}
main().catch((err) => { console.error('Test run crashed:', err); process.exit(2); });
