// Checks the claim-first sender (reminder.send.js), the pause flags and send mode of the job with fakes only.
// No database, Redis, network or messages: the real sender is never loaded.
// Run: node scripts/test-reminder-send.js
const assert = require('assert')

function stub(request, exports) {
  const file = require.resolve(request)
  require.cache[file] = { id: file, filename: file, loaded: true, exports }
}
const refuse = () => { throw new Error('this test must not use the real thing') }
// Anything that could connect or send is replaced before it can be loaded
const unexpected = []
const trap = (name) => async () => { unexpected.push(name); throw new Error('real default used') }
stub('../src/config/database', { query: refuse, connect: refuse })
stub('../src/config/redis', { isReady: false, get: trap('redis.get'), set: trap('redis.set') })
stub('../src/utils/logger', { info() {}, warn() {}, error() {}, debug() {} })
stub('../src/modules/channel/whatsapp/whatsapp.adapter', { sendTemplateMessage: trap('adapter') })
stub('../src/modules/channel/whatsapp/whatsapp.meta', { sendTemplateMessage: trap('meta'), extractWamid: (r) => r?.messages?.[0]?.id ?? null })
stub('../src/modules/channel/whatsapp/senderContext', { runAsTenant: trap('runAsTenant') })
stub('../src/modules/campaign/campaign.sender', { acquireLockByKey: trap('lock'), releaseLockByKey: trap('unlock') })

const send = require('../src/modules/notification/reminder.send')
const pause = require('../src/modules/notification/reminder.pause')
const job = require('../src/modules/notification/reminder.job')
const { formatReminderWhen } = require('../src/modules/notification/reminder.format')

const FAKE = {
  booking: 'aaaaaaaa-1111-2222-3333-444444444444',
  tenant: 'bbbbbbbb-1111-2222-3333-444444444444',
  other: 'cccccccc-1111-2222-3333-444444444444',
  customer: 'dddddddd-1111-2222-3333-444444444444',
  phone: '+919000000001',
  name: 'Testpatient Zebra',
  clinic: 'Testclinic Quokka',
  wamid: 'wamid.TESTSECRET'
}
const NOW = new Date('2026-12-05T08:30:00Z') // 14:00 IST
const candidate = (over = {}) => ({
  booking_id: FAKE.booking, tenant_id: FAKE.tenant, customer_id: FAKE.customer, booking_date: '2026-12-05', slot_time: '15:30',
  token_number: null, phone: FAKE.phone, clinic_name: FAKE.clinic, decision: { action: 'send', reason: 'due', dueAtIst: '2026-12-05 13:30' }, ...over
})
const freshRow = (over = {}) => ({
  booking_date: '2026-12-05', slot_time: '15:30', token_number: null, status: 'confirmed', arrived: false, already_reminded: false,
  booking_type: 'appointment', source: 'whatsapp', created_at_utc: '2026-12-03T06:00:00Z',
  phone: FAKE.phone, clinic_name: FAKE.clinic, tenant_status: 'active', can_send: true, ...over
})

const everyLine = []
const logTo = (lines) => Object.fromEntries(['info', 'warn', 'error'].map((level) => [level, (...args) => {
  assert.strictEqual(args.length, 1, 'logger called with more than one argument')
  lines.push(`${level} ${args[0]}`)
  everyLine.push(String(args[0]))
}]))

// A recording world for sendOneReminder
function world(over = {}) {
  const calls = []
  const lines = []
  const sends = []
  const marks = []
  const mark = (name, answer = true) => async (db, ...args) => { calls.push(name); marks.push([name, ...args]); return answer }
  const options = {
    candidate: candidate(),
    now: NOW,
    clock: () => NOW.getTime(),
    logger: logTo(lines),
    db: { query: async () => { calls.push('recheck'); return { rows: [freshRow()] } } },
    claim: {
      claimReminder: async (db, input) => { calls.push('claim'); marks.push(['claim', input]); return { claimed: true, id: 'n-1' } },
      markReminderSent: mark('sent'),
      markReminderFailed: mark('failed'),
      markReminderUnknown: mark('unknown'),
      releaseReminderClaim: mark('release')
    },
    runAsTenant: async (tenantId, fn) => { calls.push('runAsTenant'); return fn() },
    sendTemplateMessage: async (...args) => { calls.push('send'); sends.push(args); return { messages: [{ id: FAKE.wamid }] } },
    extractWamid: (r) => r?.messages?.[0]?.id ?? null,
    isValidPhone: () => true,
    ...over
  }
  return { options, calls, lines, sends, marks }
}
const recheck = (row) => ({ query: async () => ({ rows: row ? [row] : [] }) })
const metaError = (code, status = 400) => Object.assign(new Error(`secret text ${FAKE.phone}`), { isAxiosError: true, response: { status, data: { error: code === undefined ? undefined : { code, message: `secret text ${FAKE.phone}` } } } })

// A recording world for one tick of the job
function tick(count, over = {}) {
  const lines = []
  const log = { sent: [], delays: 0, sweeps: [], locks: [], pauses: [] }
  const list = Array.isArray(count) ? count : Array.from({ length: count }, () => candidate())
  const options = {
    mode: 'send',
    sendAllTenants: true,
    logger: logTo(lines),
    db: { query: refuse },
    now: () => NOW,
    clock: () => 0,
    findReminderCandidates: async () => list,
    decideReminders: (rows) => rows,
    acquireLockByKey: async (key, seconds) => { log.locks.push(['acquire', seconds]); return 'token' },
    releaseLockByKey: async () => { log.locks.push(['release']) },
    isRedisReady: () => true,
    sweepStaleClaims: async (db, minutes) => { log.sweeps.push([minutes, log.sent.length]); return 0 },
    sendOneReminder: async ({ candidate: c }) => { log.sent.push(c.tenant_id); return { result: 'sent', code: null } },
    isPaused: async () => false,
    setPause: async (...args) => { log.pauses.push(args); return true },
    delay: async () => { log.delays++ },
    ...over
  }
  return { options, lines, log }
}
const runTick = async (t) => { await job.runReminderTick(t.options); return t }
const summary = (t) => t.lines.at(-1)
const line = (candidates, eligible, sent, failed, unknown, released, skipped, paused) =>
  `info Reminder job (send): candidates ${candidates}, eligible ${eligible}, sent ${sent}, failed ${failed}, unknown ${unknown}, released ${released}, skipped ${skipped}, paused ${paused}`
const two = [candidate(), candidate({ tenant_id: FAKE.other })]

let passed = 0
let failed = 0
async function run(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok    ${name}`)
  } catch (err) {
    failed++
    console.log(`FAIL  ${name}: ${err.message}`)
  }
}

async function main() {
  // ---- one reminder ----
  await run('order: claim, re-check, send, mark sent with the message id', async () => {
    const w = world()
    assert.deepStrictEqual(await send.sendOneReminder(w.options), { result: 'sent', code: null })
    assert.deepStrictEqual(w.calls, ['claim', 'recheck', 'runAsTenant', 'send', 'sent'])
    assert.deepStrictEqual(w.marks.at(-1), ['sent', 'n-1', FAKE.wamid])
    const input = w.marks[0][1]
    assert.deepStrictEqual([input.tenantId, input.bookingId, input.customerId], [FAKE.tenant, FAKE.booking, FAKE.customer])
    assert.strictEqual(input.scheduledAtUtc.toISOString(), '2026-12-05T08:00:00.000Z')
  })
  await run('success without a readable message id stores null', async () => {
    const w = world({ sendTemplateMessage: async () => ({}) })
    assert.strictEqual((await send.sendOneReminder(w.options)).result, 'sent')
    assert.deepStrictEqual(w.marks.at(-1), ['sent', 'n-1', null])
  })
  await run('claim not obtained or failing: nothing else happens', async () => {
    for (const [claimReminder, code] of [[async () => ({ claimed: false, id: null }), 'already_claimed'], [async () => { throw new Error('db down') }, 'claim_error']]) {
      const w = world()
      w.options.claim.claimReminder = claimReminder
      assert.deepStrictEqual(await send.sendOneReminder(w.options), { result: 'skipped', code })
      assert.deepStrictEqual(w.calls, [])
      assert.strictEqual(w.sends.length, 0)
    }
  })
  for (const [name, row, code] of [
    ['booking gone', null, 'booking_gone'],
    ['cancelled', freshRow({ status: 'cancelled' }), 'status'],
    ['arrived', freshRow({ arrived: true }), 'arrived'],
    ['date changed', freshRow({ booking_date: '2026-12-06' }), 'changed'],
    ['time changed', freshRow({ slot_time: '16:00' }), 'changed'],
    ['old job already sent', freshRow({ already_reminded: true }), 'already_reminded'],
    ['tenant suspended', freshRow({ tenant_status: 'suspended' }), 'tenant_inactive'],
    ['tenant cannot send', freshRow({ can_send: false }), 'cannot_send'],
    ['no phone', freshRow({ phone: null }), 'no_phone']
  ]) {
    await run(`re-check, ${name}: released, not sent`, async () => {
      const w = world({ db: recheck(row) })
      assert.deepStrictEqual(await send.sendOneReminder(w.options), { result: 'released', code })
      assert.deepStrictEqual(w.calls, ['claim', 'release'])
    })
  }
  await run('re-check, bad phone and query error: released, not sent', async () => {
    const bad = world({ isValidPhone: () => false })
    assert.strictEqual((await send.sendOneReminder(bad.options)).code, 'bad_phone')
    const broken = world({ db: { query: async () => { throw new Error('db down') } } })
    assert.deepStrictEqual(await send.sendOneReminder(broken.options), { result: 'released', code: 'recheck_error' })
    assert.strictEqual(bad.sends.length + broken.sends.length, 0)
  })
  await run('unreadable date or time is never sent', async () => {
    for (const [over, code] of [
      [{ booking_date: null }, 'bad_date'], [{ booking_date: 'soon' }, 'bad_date'], [{ booking_date: '2026-02-30' }, 'bad_date'],
      [{ slot_time: 'soonish' }, 'bad_time'], [{ slot_time: '25:00' }, 'bad_time']
    ]) {
      const w = world({ candidate: candidate(over), db: recheck(freshRow(over)) })
      assert.deepStrictEqual(await send.sendOneReminder(w.options), { result: 'released', code })
      assert.strictEqual(w.sends.length, 0)
    }
  })
  await run('message is what the 08:00 job would send for the same booking', async () => {
    for (const [over, time] of [[{}, '14:00'], [{ slot_time: '09:00:00', token_number: 3 }, '08:00'], [{ slot_time: null, token_number: 7 }, '14:00'], [{ slot_time: null }, '14:00']]) {
      const at = Date.parse(`2026-12-05T${time}:00+05:30`)
      const w = world({ candidate: candidate(over), db: recheck(freshRow(over)), clock: () => at })
      await send.sendOneReminder(w.options)
      // The old job formats its b.* row, where node-postgres gives the DATE column as local midnight
      const oldRow = { booking_date: new Date(2026, 11, 5), slot_time: freshRow(over).slot_time, token_number: freshRow(over).token_number }
      assert.deepStrictEqual(w.sends[0], [FAKE.phone, 'appointment_reminder_v2_', 'en', [
        { type: 'body', parameters: [{ type: 'text', text: FAKE.clinic }, { type: 'text', text: formatReminderWhen(oldRow, NOW) }] }
      ]])
    }
  })
  await run('timing is checked again with the current time: released, not sent', async () => {
    const at = (time) => () => Date.parse(`2026-12-05T${time}+05:30`)
    for (const [over, time, code] of [
      [{ slot_time: '22:00' }, '21:00:00', 'timing_quiet_hours'],
      [{}, '15:00:01', 'timing_too_close_or_past'],
      [{}, '13:29:59', 'timing_not_yet'],
      [{ slot_time: null }, '18:00:01', 'timing_no_time_too_late'],
      [{ source: 'walkin', created_at_utc: '2026-12-05T04:00:00Z' }, '14:00:00', 'timing_walkin'],
      [{ source: 'walkin', created_at_utc: null }, '14:00:00', 'timing_walkin']
    ]) {
      const w = world({ candidate: candidate(over), db: recheck(freshRow(over)), clock: at(time) })
      assert.deepStrictEqual(await send.sendOneReminder(w.options), { result: 'released', code })
      assert.deepStrictEqual(w.calls, ['claim', 'release'])
    }
    const earlier = world({ db: recheck(freshRow({ source: 'walkin' })), clock: at('15:00:00') })
    assert.strictEqual((await send.sendOneReminder(earlier.options)).result, 'sent')
  })
  await run('the re-check reads what the timing rules need', async () => {
    let text
    const w = world({ db: { query: async (sql) => { text = sql; return { rows: [freshRow()] } } } })
    await send.sendOneReminder(w.options)
    for (const wanted of [/b\.booking_type/, /b\.source/, /to_char\(b\.created_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"'\) AS created_at_utc/]) assert.match(text, wanted)
  })
  await run('mark sent fails after a send: one send, no release, one log line', async () => {
    for (const markReminderSent of [async () => false, async () => { throw new Error('db down') }]) {
      const w = world()
      w.options.claim.markReminderSent = markReminderSent
      assert.strictEqual((await send.sendOneReminder(w.options)).result, 'sent')
      assert.strictEqual(w.sends.length, 1)
      assert.ok(!w.calls.includes('release') && !w.calls.includes('failed') && !w.calls.includes('unknown'))
      assert.deepStrictEqual(w.lines, ['error REMINDER_CLAIM_NOT_UPDATED step=sent result=claim_left'])
    }
  })

  // ---- classification ----
  const classified = (err) => send.classifySendError(err)
  await run('131049, 131026 and an unknown Meta code are failed, no pause', () => {
    for (const code of [131049, 131026, 999999]) assert.deepStrictEqual(classified(metaError(code)), { result: 'failed', code: String(code), pause: null })
  })
  await run('an answer without a Meta code: 500 and up unknown, below 500 failed', () => {
    for (const status of [500, 502, 504]) assert.deepStrictEqual(classified(metaError(undefined, status)), { result: 'unknown', code: `http_${status}`, pause: null })
    for (const status of [400, 404, 499]) assert.deepStrictEqual(classified(metaError(undefined, status)), { result: 'failed', code: `http_${status}`, pause: null })
  })
  await run('missing token: released with a tenant pause of 60, by code or by name', () => {
    const wanted = { result: 'released', code: 'no_token', pause: { scope: 'tenant', minutes: 60 } }
    assert.deepStrictEqual(classified(Object.assign(new Error('x'), { code: 'NO_TENANT_TOKEN' })), wanted)
    assert.deepStrictEqual(classified(Object.assign(new Error('x'), { name: 'NO_TENANT_TOKEN' })), wanted)
  })
  await run('130429, 131048, 131031, 190: released with a global pause of 30', () => {
    for (const code of [130429, 131048, 131031, 190]) {
      assert.deepStrictEqual(classified(metaError(code)), { result: 'released', code: String(code), pause: { scope: 'global', minutes: 30 } })
    }
  })
  await run('132001: released with a tenant pause of 60', () => {
    assert.deepStrictEqual(classified(metaError(132001, 404)), { result: 'released', code: '132001', pause: { scope: 'tenant', minutes: 60 } })
  })
  await run('axios error without a response is unknown', () => {
    const err = Object.assign(new Error('timeout of 20000ms exceeded'), { isAxiosError: true, code: 'ECONNABORTED' })
    assert.deepStrictEqual(classified(err), { result: 'unknown', code: 'timeout_or_network', pause: null })
  })
  const notSent = [
    [new Error('No WhatsApp Phone Number ID set for this clinic - message not sent'), 'not_sent_no_phone_id'],
    [new Error('No WhatsApp sender context - message not sent'), 'not_sent_no_phone_id'],
    [new TypeError("Cannot read properties of null (reading 'replace')"), 'not_sent_no_phone'],
    [new Error('secret text'), 'not_sent_other']
  ]
  await run('errors raised before any request are failed with a not_sent code', () => {
    for (const [err, code] of notSent) assert.deepStrictEqual(classified(err), { result: 'failed', code, pause: null })
  })
  await run('each failure records only a short code, once, with one send', async () => {
    const noToken = Object.assign(new Error(`secret ${FAKE.phone}`), { name: 'NO_TENANT_TOKEN', code: 'NO_TENANT_TOKEN' })
    const cases = [[metaError(131049), 'failed'], [metaError(190), 'release'], [metaError(132001), 'release'],
      [noToken, 'release'], [metaError(undefined, 502), 'unknown'], [metaError(undefined, 404), 'failed'],
      [Object.assign(new Error(`secret ${FAKE.phone}`), { isAxiosError: true }), 'unknown'], ...notSent.map(([err]) => [err, 'failed'])]
    for (const [err, step] of cases) {
      let attempts = 0
      const w = world({ sendTemplateMessage: async () => { attempts++; throw err } })
      const outcome = await send.sendOneReminder(w.options)
      assert.strictEqual(attempts, 1)
      assert.deepStrictEqual(w.calls, ['claim', 'recheck', 'runAsTenant', step])
      const stored = w.marks.at(-1).slice(1)
      assert.ok(stored.every((value) => typeof value === 'string' && value.length <= 40 && !value.includes('secret')))
      assert.ok(!JSON.stringify(outcome).includes('secret') && !JSON.stringify(outcome).includes(FAKE.phone))
    }
  })
  await run('a failure that cannot be recorded leaves the claim and does not throw', async () => {
    const w = world({ sendTemplateMessage: async () => { throw metaError(131049) } })
    w.options.claim.markReminderFailed = async () => { throw new Error('db down') }
    assert.strictEqual((await send.sendOneReminder(w.options)).result, 'failed')
    assert.deepStrictEqual(w.lines, ['error REMINDER_CLAIM_NOT_UPDATED step=failed result=claim_left'])
  })

  // ---- pause flags ----
  const quiet = { warn() {} }
  await run('pause flags: keys, lifetime and reading back', async () => {
    const store = new Map()
    const calls = []
    const redis = { isReady: true, get: async (k) => store.get(k) ?? null, set: async (k, v, o) => { calls.push([k, o]); store.set(k, v) } }
    const deps = { redis, logger: quiet }
    assert.strictEqual(await pause.isPaused('global', undefined, deps), false)
    assert.strictEqual(await pause.setPause('global', undefined, 30, deps), true)
    assert.strictEqual(await pause.setPause('tenant', FAKE.tenant, 60, deps), true)
    assert.deepStrictEqual(calls, [['reminder_pause:global', { EX: 1800 }], [`reminder_pause:tenant:${FAKE.tenant}`, { EX: 3600 }]])
    assert.strictEqual(await pause.isPaused('global', undefined, deps), true)
    assert.strictEqual(await pause.isPaused('tenant', FAKE.tenant, deps), true)
    assert.strictEqual(await pause.isPaused('tenant', FAKE.other, deps), false)
  })
  await run('pause flags fail closed when Redis is unavailable', async () => {
    for (const redis of [{ isReady: false, get: refuse, set: refuse }, { isReady: true, get: async () => { throw new Error('down') }, set: async () => { throw new Error('down') } }]) {
      assert.strictEqual(await pause.isPaused('global', undefined, { redis, logger: quiet }), true)
      assert.strictEqual(await pause.setPause('global', undefined, 30, { redis, logger: quiet }), false)
    }
    assert.strictEqual(await pause.isPaused('tenant', undefined, { redis: { isReady: true, get: async () => null }, logger: quiet }), true)
  })

  // ---- the job ----
  await run('guard: never all tenants, and at most one test tenant', () => {
    assert.strictEqual(job.REMINDER_SEND_ALL_TENANTS, false)
    assert.ok(Array.isArray(job.REMINDER_TEST_TENANT_IDS) && job.REMINDER_TEST_TENANT_IDS.length <= 1)
  })
  await run('with the list and flag as set in the code, other clinics are sent nothing', async () => {
    const t = tick(two)
    delete t.options.sendAllTenants
    await runTick(t)
    assert.strictEqual(t.log.sent.length, 0)
    assert.strictEqual(summary(t), line(2, 0, 0, 0, 0, 0, 0, 0))
  })
  await run('log mode never sends, sweeps or pauses', async () => {
    const t = tick(two, { mode: 'log', sendOneReminder: refuse, sweepStaleClaims: refuse, setPause: refuse, isPaused: refuse })
    await runTick(t)
    assert.strictEqual(t.lines.length, 1)
    assert.ok(t.lines[0].startsWith('info Reminder job (log-only): candidates 2, send 2'))
    assert.deepStrictEqual(t.log.locks, [['acquire', 240], ['release']])
  })
  await run('a test list restricts to its tenants; the flag allows all', async () => {
    const listed = await runTick(tick(two, { sendAllTenants: false, testTenantIds: [FAKE.other] }))
    assert.deepStrictEqual(listed.log.sent, [FAKE.other])
    assert.strictEqual(summary(listed), line(2, 1, 1, 0, 0, 0, 0, 0))
    const all = await runTick(tick(two))
    assert.deepStrictEqual(all.log.sent, [FAKE.tenant, FAKE.other])
  })
  await run('only decisions of send are sent', async () => {
    const t = await runTick(tick([candidate({ decision: { action: 'wait', reason: 'not_yet' } }), candidate({ decision: { action: 'skip', reason: 'status' } })]))
    assert.strictEqual(summary(t), line(2, 0, 0, 0, 0, 0, 0, 0))
  })
  await run('send tick: lock 600, sweep once before any send, delay only between sends', async () => {
    const t = await runTick(tick(3))
    assert.deepStrictEqual(t.log.locks, [['acquire', 600], ['release']])
    assert.deepStrictEqual(t.log.sweeps, [[15, 0]])
    assert.strictEqual(t.log.delays, 2)
    assert.strictEqual(summary(t), line(3, 3, 3, 0, 0, 0, 0, 0))
    assert.strictEqual((await runTick(tick(1))).log.delays, 0)
  })
  await run('at most 25 per tick', async () => {
    const t = await runTick(tick(40))
    assert.strictEqual(t.log.sent.length, 25)
    assert.strictEqual(t.log.delays, 24)
  })
  await run('no new send after the time budget', async () => {
    let time = 0
    const t = tick(10, { clock: () => time })
    const real = t.options.sendOneReminder
    t.options.sendOneReminder = async (o) => { time += 100000; return real(o) }
    await runTick(t)
    assert.strictEqual(t.log.sent.length, 3) // started at 0 s, 100 s and 200 s
    assert.strictEqual(t.log.delays, 2)
  })
  await run('a global pause result stops the rest of the tick', async () => {
    const t = tick([...two, candidate()])
    t.options.sendOneReminder = async () => { t.log.sent.push(1); return { result: 'released', code: '190', pause: { scope: 'global', minutes: 30 } } }
    await runTick(t)
    assert.strictEqual(t.log.sent.length, 1)
    assert.deepStrictEqual(t.log.pauses, [['global', undefined, 30]])
    assert.deepStrictEqual(t.lines, ['info Reminder job (send): failed code=190 result=released', line(3, 3, 0, 0, 0, 1, 0, 2)])
  })
  await run('a tenant pause result skips only that tenant, even if the flag is not stored', async () => {
    const t = tick([candidate(), candidate(), candidate({ tenant_id: FAKE.other })], { setPause: async () => false })
    t.options.sendOneReminder = async ({ candidate: c }) => {
      t.log.sent.push(c.tenant_id)
      return c.tenant_id === FAKE.tenant ? { result: 'released', code: '132001', pause: { scope: 'tenant', minutes: 60 } } : { result: 'sent', code: null }
    }
    await runTick(t)
    assert.deepStrictEqual(t.log.sent, [FAKE.tenant, FAKE.other])
    assert.strictEqual(summary(t), line(3, 3, 1, 0, 0, 1, 0, 1))
  })
  await run('existing pause flags are honoured; unreadable flags send nothing', async () => {
    const tenant = await runTick(tick(two, { isPaused: async (scope, id) => scope === 'tenant' && id === FAKE.tenant }))
    assert.deepStrictEqual(tenant.log.sent, [FAKE.other])
    const global = await runTick(tick(two, { isPaused: async (scope) => scope === 'global' }))
    assert.strictEqual(summary(global), line(2, 2, 0, 0, 0, 0, 0, 2))
    const noRedis = tick(two)
    delete noRedis.options.isPaused
    await runTick(noRedis)
    assert.strictEqual(noRedis.log.sent.length, 0)
  })
  await run('failures are counted and logged by code only', async () => {
    const results = [{ result: 'failed', code: '131049' }, { result: 'unknown', code: 'timeout_or_network' }, { result: 'released', code: 'changed' }, { result: 'skipped', code: 'already_claimed' }]
    const t = await runTick(tick(4, { sendOneReminder: async () => results.shift() }))
    assert.deepStrictEqual(t.lines, [
      'info Reminder job (send): failed code=131049 result=failed',
      'info Reminder job (send): failed code=timeout_or_network result=unknown',
      line(4, 4, 0, 1, 1, 1, 1, 0)
    ])
  })
  await run('job with the real sendOneReminder and fake send: claim before send', async () => {
    const w = world()
    // The job hands its clock to the sender for the timing re-check, so it must be a real moment here
    const t = tick([candidate()], { clock: () => NOW.getTime() })
    t.options.sendOneReminder = (o) => send.sendOneReminder({ ...w.options, ...o, logger: w.options.logger, db: w.options.db })
    await runTick(t)
    assert.deepStrictEqual(w.calls, ['claim', 'recheck', 'runAsTenant', 'send', 'sent'])
  })
  await run('the lock is released after an error anywhere in a send tick', async () => {
    for (const key of ['sweepStaleClaims', 'findReminderCandidates', 'sendOneReminder', 'isPaused', 'delay']) {
      const t = await runTick(tick(2, { [key]: async () => { throw new Error(`boom ${FAKE.booking}`) } }))
      assert.deepStrictEqual(t.log.locks.at(-1), ['release'], key)
      assert.strictEqual(summary(t), 'error Reminder job (send) error: boom #', key)
    }
  })
  await run('no log line holds a long number, id, phone, name or message id', () => {
    assert.ok(everyLine.length > 10)
    for (const text of everyLine) {
      assert.ok(!/\d{7,}/.test(text), 'long number')
      for (const value of Object.values(FAKE)) assert.ok(!text.includes(value), 'test value in a log line')
    }
  })
  await run('no real sender, lock or Redis command was used', () => assert.deepStrictEqual(unexpected, []))

  console.log(`\nTZ=${process.env.TZ || '(not set)'} offsetMinutes=${new Date(2026, 11, 4).getTimezoneOffset()}: ${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main()
