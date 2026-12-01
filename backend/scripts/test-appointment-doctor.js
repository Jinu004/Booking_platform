// Test of the rule "the AI's doctor_name for start_appointment_booking is used only when the patient named that doctor recently".
// Plain Node with the built-in assert module. No database, no Redis, no Gemini, no Meta, no network: createFlow(deps) takes fake
// state / clinic / db objects. Run:  node scripts/test-appointment-doctor.js   (from the backend folder)
//
// The real recentPatientTexts() runs a SQL query that keeps only the patient's own rows (role = 'user') of the last 30 minutes. The fake
// below does the same filtering in JavaScript so the logic around it can be tested; a separate check reads the real source file and
// makes sure the SQL still says role = 'user' and the 30 minutes.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const flowPath = path.join(__dirname, '..', 'src', 'modules', 'channel', 'whatsapp', 'appointment.flow.js');
const { createFlow, doctorKey, doctorsNamedIn, mostSpecific, resolveDoctorName, MESSAGES } = require(flowPath);
const { doctorNameForLog, DOCTOR_NAME_LOG_TOOLS } = require('../src/utils/toolLog');

// ---- the clinic used in most cases (like Skin Clinic: 5 active doctors, list in name order)
const DOCTORS = [
  { id: 'd-ajesh', name: 'Dr. Ajesh', specialization: 'Dermatology' },
  { id: 'd-hari', name: 'Dr. Hari Krishnan', specialization: 'Dermatology' },
  { id: 'd-jerry', name: 'Dr. Jerry Rigg', specialization: 'Dermatology' },
  { id: 'd-lena', name: 'Dr. Lena Thomas', specialization: 'Dermatology' },
  { id: 'd-rahul', name: 'Dr. Rahul', specialization: 'Anaesthesiology' }
];

const CTX = { tenant: { id: 't1', name: 'Test Clinic' }, conversation: { id: 'c1' }, customer: { id: 'u1', phone: '+910000000000' }, phone: '+910000000000', source: 'meta' };

// message: { role, type, content, minutesAgo }
function makeFlow({ doctors = DOCTORS, messages = [], dbThrows = false } = {}) {
  const calls = { dbReads: 0, saves: [], logs: [] };
  const deps = {
    now: () => new Date('2026-12-01T07:10:00Z'),
    state: {
      get: async () => null,
      set: async (tenantId, phone, flow) => { calls.saves.push(flow); return flow; },
      clear: async () => null
    },
    clinic: {
      listDoctors: async () => doctors,
      getSlots: async () => [],
      visitMinutes: () => 10,
      createAppointment: async () => { throw new Error('not used in these tests'); }
    },
    db: {
      listPatients: async () => [],
      hasSameDayBooking: async () => false,
      // Same filter as the real SQL: the patient's own messages (role 'user'), the last 30 minutes, newest first, at most 20
      recentPatientTexts: async () => {
        calls.dbReads += 1;
        if (dbThrows) throw new Error('database is down');
        return messages
          .filter((m) => m.role === 'user' && m.minutesAgo <= 30)
          .sort((a, b) => a.minutesAgo - b.minutesAgo)
          .slice(0, 20)
          .map((m) => m.content);
      }
    },
    log: { info: (line) => calls.logs.push(line), warn: (line) => calls.logs.push(line) }
  };
  return { flow: createFlow(deps), calls };
}

// What startBooking(...) did, in plain words
const kindOf = (specs) => (specs[0] && specs[0].type === 'list' ? 'list' : (specs[0] && specs[0].body === MESSAGES.askDayTime() ? 'asked_time' : 'other'));
const savedDoctor = (calls) => (calls.saves.length ? calls.saves[calls.saves.length - 1].doctorId : null);
const lastLog = (calls) => calls.logs[calls.logs.length - 1] || '';

// The way startFromTool calls it
const start = (flow, aiName, latest) => flow.startBooking(CTX, { doctorName: aiName, conversationId: 'c1', latestMessage: latest, fromAi: true });

let passed = 0;
let failed = 0;
const pending = [];
function test(name, fn) { pending.push({ name, fn }); }

// ---------------------------------------------------------------------------------------------------------------------
// The scenarios (a) to (l)
// ---------------------------------------------------------------------------------------------------------------------

test('(a) "book with Dr Ajesh" in the same message, AI passes "Ajesh": accepted', async () => {
  const { flow, calls } = makeFlow({ messages: [{ role: 'user', type: 'text', content: 'book with Dr Ajesh', minutesAgo: 0 }] });
  const specs = await start(flow, 'Ajesh', 'book with Dr Ajesh');
  assert.strictEqual(kindOf(specs), 'asked_time');
  assert.strictEqual(savedDoctor(calls), 'd-ajesh');
  assert.match(lastLog(calls), /supplied=yes resolved=d-ajesh result=accepted/);
});

test('(b) "Is Dr Ajesh free today?" 5 minutes ago, now "ok book it", AI passes "Ajesh": accepted', async () => {
  const { flow, calls } = makeFlow({ messages: [
    { role: 'user', type: 'text', content: 'Is Dr Ajesh free today?', minutesAgo: 5 },
    { role: 'user', type: 'text', content: 'ok book it', minutesAgo: 0 }
  ] });
  const specs = await start(flow, 'Ajesh', 'ok book it');
  assert.strictEqual(kindOf(specs), 'asked_time');
  assert.strictEqual(savedDoctor(calls), 'd-ajesh');
});

test('(b2) the same but the mention is 45 minutes old: list shown', async () => {
  const { flow, calls } = makeFlow({ messages: [
    { role: 'user', type: 'text', content: 'Is Dr Ajesh free today?', minutesAgo: 45 },
    { role: 'user', type: 'text', content: 'ok book it', minutesAgo: 0 }
  ] });
  const specs = await start(flow, 'Ajesh', 'ok book it');
  assert.strictEqual(kindOf(specs), 'list');
  assert.match(lastLog(calls), /result=not_named_recently/);
});

test('(c) a tapped title "Dr. Hari Krishnan" (interactive, role user) 10 minutes ago counts', async () => {
  const { flow, calls } = makeFlow({ messages: [
    { role: 'user', type: 'interactive', content: 'Dr. Hari Krishnan', minutesAgo: 10 },
    { role: 'user', type: 'text', content: 'I want to book an appointment', minutesAgo: 0 }
  ] });
  const specs = await start(flow, 'Hari Krishnan', 'I want to book an appointment');
  assert.strictEqual(kindOf(specs), 'asked_time');
  assert.strictEqual(savedDoctor(calls), 'd-hari');
});

test('(d) doctor tap from days ago, now "I want to book an appointment", AI passes "Hari Krishnan": list shown (the 1 Dec case)', async () => {
  const { flow, calls } = makeFlow({ messages: [
    { role: 'user', type: 'interactive', content: 'Dr. Hari Krishnan', minutesAgo: 4 * 24 * 60 },
    { role: 'assistant', type: 'text', content: 'Sure! When would be convenient for you?', minutesAgo: 4 * 24 * 60 },
    { role: 'user', type: 'text', content: 'I want to book an appointment', minutesAgo: 0 }
  ] });
  const specs = await start(flow, 'Hari Krishnan', 'I want to book an appointment');
  assert.strictEqual(kindOf(specs), 'list');
  assert.strictEqual(calls.saves[calls.saves.length - 1].step, 'apt_doctor');
  assert.match(lastLog(calls), /resolved=d-hari result=not_named_recently/);
});

test('(e) single-doctor clinic: auto-picked and the database is not even read', async () => {
  const one = [{ id: 'd-only', name: 'Dr. Meera Nair', specialization: 'Dermatology' }];
  for (const aiName of ['Anything', undefined]) {
    const { flow, calls } = makeFlow({ doctors: one, messages: [] });
    const specs = await start(flow, aiName, 'I want to book an appointment');
    assert.strictEqual(kindOf(specs), 'asked_time');
    assert.strictEqual(savedDoctor(calls), 'd-only');
    assert.strictEqual(calls.dbReads, 0, 'the database must not be read for a single doctor');
  }
});

test('(f) "any doctor" / "whoever is free": list shown (AI passes nothing, "any doctor" or "any")', async () => {
  for (const aiName of [undefined, '', 'any doctor', 'any', 'whoever is free']) {
    const { flow, calls } = makeFlow({ messages: [{ role: 'user', type: 'text', content: 'any doctor is fine', minutesAgo: 0 }] });
    const specs = await start(flow, aiName, 'any doctor is fine');
    assert.strictEqual(kindOf(specs), 'list', `AI name ${JSON.stringify(aiName)}`);
    assert.strictEqual(calls.dbReads, 0, 'no name to check, so no database read');
  }
});

test('(f2) no name supplied by the AI is logged as not_supplied', async () => {
  const { flow, calls } = makeFlow();
  await start(flow, undefined, 'I want to book');
  assert.match(lastLog(calls), /supplied=no resolved=none result=not_supplied/);
});

test('(g) only an assistant or staff message mentions a doctor: list shown', async () => {
  const { flow, calls } = makeFlow({ messages: [
    { role: 'assistant', type: 'text', content: 'Here are the nearest times for Dr. Ajesh on Tue, 1 Dec:', minutesAgo: 3 },
    { role: 'staff', type: 'text', content: 'Dr. Ajesh is in today', minutesAgo: 2 },
    { role: 'user', type: 'text', content: 'ok book it', minutesAgo: 0 }
  ] });
  const specs = await start(flow, 'Ajesh', 'ok book it');
  assert.strictEqual(kindOf(specs), 'list');
});

test('(h) "not Dr Ajesh" does not count; a later doctor in the same text does', async () => {
  let t = makeFlow({ messages: [{ role: 'user', type: 'text', content: 'I do not want Dr Ajesh', minutesAgo: 0 }] });
  assert.strictEqual(kindOf(await start(t.flow, 'Ajesh', 'I do not want Dr Ajesh')), 'list');
  const both = 'no, not Dr Ajesh, Dr Rahul please';
  t = makeFlow({ messages: [{ role: 'user', type: 'text', content: both, minutesAgo: 0 }] });
  const specs = await start(t.flow, 'Rahul', both);
  assert.strictEqual(kindOf(specs), 'asked_time');
  assert.strictEqual(savedDoctor(t.calls), 'd-rahul');
  t = makeFlow({ messages: [{ role: 'user', type: 'text', content: both, minutesAgo: 0 }] });
  assert.strictEqual(kindOf(await start(t.flow, 'Ajesh', both)), 'list');
});

test('(i) the AI passes "Dr", "Dr.", "a" or "dr a": list shown, never the first doctor alphabetically', async () => {
  for (const aiName of ['Dr', 'Dr.', 'a', 'dr a', 'Dr ', '  ']) {
    const { flow, calls } = makeFlow({ messages: [{ role: 'user', type: 'text', content: 'book with Dr Ajesh', minutesAgo: 0 }] });
    const specs = await start(flow, aiName, 'book with Dr Ajesh');
    assert.strictEqual(kindOf(specs), 'list', `AI name ${JSON.stringify(aiName)}`);
    assert.notStrictEqual(savedDoctor(calls), 'd-ajesh');
  }
});

test('(j) the AI passes "Dr Ajesh" (no dot) / "dr.ajesh" / "AJESH" and the patient wrote it: accepted', async () => {
  for (const aiName of ['Dr Ajesh', 'dr.ajesh', 'AJESH', 'Dr. Ajesh']) {
    const { flow, calls } = makeFlow({ messages: [{ role: 'user', type: 'text', content: 'book dr.ajesh please', minutesAgo: 0 }] });
    const specs = await start(flow, aiName, 'book dr.ajesh please');
    assert.strictEqual(kindOf(specs), 'asked_time', `AI name ${aiName}`);
    assert.strictEqual(savedDoctor(calls), 'd-ajesh');
  }
});

test('(k) the database read throws: list shown and logged as db_error', async () => {
  const { flow, calls } = makeFlow({ dbThrows: true });
  const specs = await start(flow, 'Ajesh', 'book with Dr Ajesh');
  assert.strictEqual(kindOf(specs), 'list');
  assert.match(lastLog(calls), /resolved=d-ajesh result=db_error/);
});

test('(k2) the inbound text alone is enough when the database returns nothing (inbound save failed)', async () => {
  const { flow } = makeFlow({ messages: [] });
  assert.strictEqual(kindOf(await start(flow, 'Ajesh', 'book with Dr Ajesh')), 'asked_time');
});

test('(l) "Ajesh" and "Ajesh Kumar": the exact written name wins, never a silent wrong pick', async () => {
  const pair = [
    { id: 'd-a', name: 'Dr. Ajesh', specialization: 'Dermatology' },
    { id: 'd-ak', name: 'Dr. Ajesh Kumar', specialization: 'Dermatology' }
  ];
  // patient writes the long name, AI passes the long name: the long doctor
  let t = makeFlow({ doctors: pair, messages: [{ role: 'user', type: 'text', content: 'book Dr Ajesh Kumar', minutesAgo: 0 }] });
  assert.strictEqual(kindOf(await start(t.flow, 'Ajesh Kumar', 'book Dr Ajesh Kumar')), 'asked_time');
  assert.strictEqual(savedDoctor(t.calls), 'd-ak');
  // patient writes the long name, AI passes only "Ajesh" (that is the SHORT doctor): not what the patient wrote, so the list
  t = makeFlow({ doctors: pair, messages: [{ role: 'user', type: 'text', content: 'book Dr Ajesh Kumar', minutesAgo: 0 }] });
  assert.strictEqual(kindOf(await start(t.flow, 'Ajesh', 'book Dr Ajesh Kumar')), 'list');
  // patient writes only "Ajesh": the exact short doctor
  t = makeFlow({ doctors: pair, messages: [{ role: 'user', type: 'text', content: 'book Dr Ajesh', minutesAgo: 0 }] });
  assert.strictEqual(kindOf(await start(t.flow, 'Ajesh', 'book Dr Ajesh')), 'asked_time');
  assert.strictEqual(savedDoctor(t.calls), 'd-a');
  // AI passes just "Kumar": only one doctor has that word, and the patient wrote the long name
  t = makeFlow({ doctors: pair, messages: [{ role: 'user', type: 'text', content: 'book Dr Ajesh Kumar', minutesAgo: 0 }] });
  assert.strictEqual(kindOf(await start(t.flow, 'Kumar', 'book Dr Ajesh Kumar')), 'asked_time');
  assert.strictEqual(savedDoctor(t.calls), 'd-ak');
});

// ---------------------------------------------------------------------------------------------------------------------
// More checks of the helpers and the wiring
// ---------------------------------------------------------------------------------------------------------------------

test('two doctors named in the recent texts: ambiguous, list shown', async () => {
  const { flow, calls } = makeFlow({ messages: [{ role: 'user', type: 'text', content: 'Is Dr Ajesh or Dr Lena Thomas free?', minutesAgo: 1 }] });
  assert.strictEqual(kindOf(await start(flow, 'Ajesh', 'ok book')), 'list');
  assert.match(lastLog(calls), /result=ambiguous/);
});

test('the patient named a different doctor than the AI passed: list shown', async () => {
  const { flow, calls } = makeFlow({ messages: [{ role: 'user', type: 'text', content: 'book Dr Lena Thomas', minutesAgo: 0 }] });
  assert.strictEqual(kindOf(await start(flow, 'Hari Krishnan', 'book Dr Lena Thomas')), 'list');
  assert.match(lastLog(calls), /result=not_named_recently/);
});

test('a partial name ("Dr Hari") from the patient is not enough: list shown (safe direction)', async () => {
  const { flow } = makeFlow({ messages: [{ role: 'user', type: 'text', content: 'book Dr Hari', minutesAgo: 0 }] });
  assert.strictEqual(kindOf(await start(flow, 'Hari Krishnan', 'book Dr Hari')), 'list');
});

test('the AI passes a name that matches no doctor: list shown, logged as no_match', async () => {
  const { flow, calls } = makeFlow();
  assert.strictEqual(kindOf(await start(flow, 'Dr Nobody', 'book Dr Nobody')), 'list');
  assert.match(lastLog(calls), /supplied=yes resolved=none result=no_match/);
});

test('the decision log line has no doctor names and no patient text', async () => {
  const { flow, calls } = makeFlow({ messages: [{ role: 'user', type: 'text', content: 'book Dr Ajesh', minutesAgo: 0 }] });
  await start(flow, 'Ajesh', 'book Dr Ajesh');
  assert.strictEqual(calls.logs.length, 1);
  // only ids and the decision: the line is exactly this, so it holds no doctor name, no patient text and no phone number
  assert.strictEqual(calls.logs[0], 'APT_FLOW doctor_arg supplied=yes resolved=d-ajesh result=accepted tenant=t1');
  assert.doesNotMatch(calls.logs[0], /book|Dr\.|\+91/i);
});

test('startBooking without fromAi and without a name (typed "Book Appointment") shows the list and logs nothing', async () => {
  const { flow, calls } = makeFlow();
  const specs = await flow.startBooking(CTX, {});
  assert.strictEqual(kindOf(specs), 'list');
  assert.strictEqual(calls.logs.length, 0);
  assert.strictEqual(calls.dbReads, 0);
});

test('whole words only: "raj" does not match "rajesh", and names under 3 letters never match', async () => {
  const docs = [
    { id: 'd1', name: 'Dr. Raj' }, { id: 'd2', name: 'Dr. Rajesh' }, { id: 'd3', name: 'Dr. Al' }
  ];
  assert.deepStrictEqual(doctorsNamedIn(docs, ['book Dr Rajesh']).map((d) => d.id), ['d2']);
  assert.deepStrictEqual(doctorsNamedIn(docs, ['book Dr Raj']).map((d) => d.id), ['d1']);
  assert.deepStrictEqual(doctorsNamedIn(docs, ['hello Al, call me']).map((d) => d.id), []);
  assert.deepStrictEqual(doctorsNamedIn(docs, ['I want a quality doctor ali']).map((d) => d.id), []);
});

test('doctorKey and resolveDoctorName basics', async () => {
  assert.strictEqual(doctorKey('Dr. Hari Krishnan'), 'hari krishnan');
  assert.strictEqual(doctorKey('Dr Hari Krishnan'), 'hari krishnan');
  assert.strictEqual(doctorKey('DR.Hari'), 'hari');
  assert.strictEqual(doctorKey('Draper'), 'draper');
  assert.strictEqual(doctorKey("Dr. D'Souza"), "d'souza");
  assert.strictEqual(resolveDoctorName(DOCTORS, 'Thomas').doctor.id, 'd-lena');
  assert.strictEqual(resolveDoctorName(DOCTORS, 'dr hari krishnan').doctor.id, 'd-hari');
  assert.strictEqual(resolveDoctorName(DOCTORS, 'Dr').reason, 'no_match');
  assert.strictEqual(resolveDoctorName(DOCTORS, 'Dr. Ra').reason, 'no_match'); // "ra" is under 3 letters
  const dup = [{ id: 'x', name: 'Dr. Ann Lee' }, { id: 'y', name: 'Dr. Bob Lee' }];
  assert.strictEqual(resolveDoctorName(dup, 'Lee').reason, 'ambiguous');
  assert.deepStrictEqual(mostSpecific(doctorsNamedIn([{ id: 'a', name: 'Dr. Ajesh' }, { id: 'b', name: 'Dr. Ajesh Kumar' }], ['Ajesh Kumar'])).map((d) => d.id), ['b']);
});

test('the real SQL still reads only the patient\'s own rows of the last 30 minutes (static check of the source)', async () => {
  const source = fs.readFileSync(flowPath, 'utf8');
  const m = source.match(/recentPatientTexts: async \(conversationId\) => \(await pool\.query\(\s*`([^`]+)`/);
  assert.ok(m, 'recentPatientTexts query not found');
  assert.strictEqual(m[1], "SELECT created_at, type, content FROM messages WHERE conversation_id = $1 AND role = 'user' AND created_at >= now() - interval '30 minutes' ORDER BY created_at DESC LIMIT 20");
});

test('tool-call logging helper: doctor name only, digits stripped, cut to 40, two tools', async () => {
  assert.deepStrictEqual(DOCTOR_NAME_LOG_TOOLS, ['start_appointment_booking', 'check_doctor_availability']);
  assert.strictEqual(doctorNameForLog('Ajesh'), 'Ajesh');
  assert.strictEqual(doctorNameForLog(undefined), '-');
  assert.strictEqual(doctorNameForLog('Dr Ajesh 9876543210'), 'Dr Ajesh');
  assert.strictEqual(doctorNameForLog('a\nb\tc'), 'a b c');
  assert.strictEqual(doctorNameForLog('x'.repeat(100)).length, 40);
});

// ---------------------------------------------------------------------------------------------------------------------

(async () => {
  for (const { name, fn } of pending) {
    try {
      await fn();
      passed += 1;
      console.log(`PASS  ${name}`);
    } catch (err) {
      failed += 1;
      console.log(`FAIL  ${name}\n      ${String(err && err.message).split('\n').join('\n      ')}`);
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
