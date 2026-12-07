// Checks the log-only reminder job (reminder.job.js) with injected fakes. No database, Redis, network or messages.
// Run: node scripts/test-reminder-job.js
const assert = require('assert')
const fs = require('fs')

// Every module that could claim, send or connect is replaced by spies before anything can load the real one
const forbidden = []
const spy = (name) => (...args) => { forbidden.push(name); return Promise.resolve(args.length) }
function stub(request, exports) {
  const file = require.resolve(request)
  require.cache[file] = { id: file, filename: file, loaded: true, exports }
}
const spies = (...names) => Object.fromEntries(names.map((name) => [name, spy(name)]))
const defaultLock = []
stub('../src/modules/notification/reminder.claim', spies('claimReminder', 'markReminderSent', 'markReminderFailed', 'markReminderUnknown', 'releaseReminderClaim', 'sweepStaleClaims'))
stub('../src/modules/channel/whatsapp/whatsapp.meta', spies('sendTemplateMessage', 'sendTextMessage', 'sendMessage'))
stub('../src/modules/channel/whatsapp/whatsapp.adapter', spies('sendTemplateMessage', 'sendTextMessage', 'sendMessage'))
stub('../src/modules/notification/notification.scheduler', spies('initializeSchedulers'))
stub('../src/modules/campaign/campaign.sender', {
  ...spies('runCampaignTick'),
  acquireLockByKey: async (key, seconds) => { defaultLock.push(['acquire', key, seconds]); return 'default-token' },
  releaseLockByKey: async (key, token) => { defaultLock.push(['release', key, token]) }
})
const refuse = () => { throw new Error('this test must not touch the database') }
stub('../src/config/database', { query: refuse, connect: refuse })
stub('../src/utils/logger', { info() {}, warn() {}, error() {}, debug() {} })

const job = require('../src/modules/notification/reminder.job')

const FAKE = {
  booking: 'aaaaaaaa-1111-2222-3333-444444444444',
  tenant: 'bbbbbbbb-1111-2222-3333-444444444444',
  phone: '+919000000001',
  name: 'Testpatient Zebra',
  clinic: 'Testclinic Quokka'
}
const NOW = new Date('2026-12-05T08:30:00Z') // 14:00 IST
const row = (over = {}) => ({
  booking_id: FAKE.booking, tenant_id: FAKE.tenant, phone: FAKE.phone, patient_name: FAKE.name, clinic_name: FAKE.clinic,
  booking_date: '2026-12-05', slot_time: '15:30', booking_type: 'appointment', source: 'whatsapp', status: 'confirmed',
  arrived: false, created_at_utc: '2026-12-03T06:00:00Z', ...over
})

const everyLine = []
function harness(over = {}) {
  const lines = []
  const locks = []
  const finds = []
  const write = (level) => (...args) => {
    assert.strictEqual(args.length, 1, 'logger called with more than one argument')
    lines.push(`${level} ${args[0]}`)
    everyLine.push(args[0])
  }
  const options = {
    // Said here, so these tests do not depend on the mode the job is switched to
    mode: 'log',
    logger: { info: write('info'), warn: write('warn'), error: write('error') },
    isRedisReady: () => true,
    db: { query: refuse },
    now: () => NOW,
    findReminderCandidates: async () => { finds.push(1); return [row(), row(), row({ slot_time: '19:00' }), row({ status: 'cancelled' })] },
    acquireLockByKey: async (key, seconds) => { locks.push(['acquire', key, seconds]); return 'token-1' },
    releaseLockByKey: async (key, token) => { locks.push(['release', key, token]) },
    ...over
  }
  return { options, lines, locks, finds }
}
const ACQUIRE = ['acquire', 'reminder:job:lock', 240]
const RELEASE = ['release', 'reminder:job:lock', 'token-1']
const SUMMARY = 'info Reminder job (log-only): candidates 4, send 2, wait 1, skip 1, reasons {due: 2, not_yet: 1, status: 1}'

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
  await run('normal tick: one line with the right counts, lock taken and released', async () => {
    const h = harness()
    await job.runReminderTick(h.options)
    assert.deepStrictEqual(h.lines, [SUMMARY])
    assert.deepStrictEqual(h.locks, [ACQUIRE, RELEASE])
  })
  await run('no candidates: zero counts', async () => {
    const h = harness({ findReminderCandidates: async () => [] })
    await job.runReminderTick(h.options)
    assert.deepStrictEqual(h.lines, ['info Reminder job (log-only): candidates 0, send 0, wait 0, skip 0, reasons {}'])
  })
  await run('lock not obtained: no query, skipped line, nothing released', async () => {
    const h = harness({ acquireLockByKey: async () => null })
    await job.runReminderTick(h.options)
    assert.deepStrictEqual(h.lines, ['info Reminder job (log-only): skipped, lock held'])
    assert.strictEqual(h.finds.length, 0)
    assert.deepStrictEqual(h.locks, [])
  })
  await run('Redis unavailable is told apart from a held lock', async () => {
    const h = harness({ acquireLockByKey: async () => null, isRedisReady: () => false })
    await job.runReminderTick(h.options)
    assert.deepStrictEqual(h.lines, ['warn Reminder job (log-only): skipped, Redis unavailable'])
    assert.strictEqual(h.finds.length, 0)
  })
  await run('tick already running: the second call returns at once', async () => {
    let finish
    const first = harness({ findReminderCandidates: () => new Promise((resolve) => { finish = resolve }) })
    const second = harness()
    const pending = job.runReminderTick(first.options)
    await job.runReminderTick(second.options)
    assert.deepStrictEqual(second.lines, ['info Reminder job (log-only): skipped, previous tick still running'])
    assert.deepStrictEqual(second.locks, [])
    assert.strictEqual(second.finds.length, 0)
    await new Promise((resolve) => setImmediate(resolve))
    finish([])
    await pending
    assert.deepStrictEqual(first.locks, [ACQUIRE, RELEASE])
  })
  await run('query error: one error line, lock released, no throw, next tick runs', async () => {
    const err = Object.assign(new Error(`bad value "${FAKE.booking}" and ${FAKE.phone}\n${'x'.repeat(200)}`), { code: '22P02' })
    const h = harness({ findReminderCandidates: async () => { throw err } })
    await job.runReminderTick(h.options)
    assert.strictEqual(h.lines.length, 1)
    assert.ok(h.lines[0].startsWith('error Reminder job (log-only) error: 22P02 bad value "#" and +# x'), h.lines[0])
    assert.strictEqual(h.lines[0].length, 'error Reminder job (log-only) error: 22P02 '.length + 100)
    assert.deepStrictEqual(h.locks, [ACQUIRE, RELEASE])
    const next = harness()
    await job.runReminderTick(next.options)
    assert.deepStrictEqual(next.lines, [SUMMARY])
  })
  await run('lock or release errors do not escape either', async () => {
    for (const over of [{ acquireLockByKey: async () => { throw new Error('redis down') } }, { releaseLockByKey: async () => { throw new Error('redis down') } }]) {
      const h = harness(over)
      await job.runReminderTick(h.options)
      assert.strictEqual(h.lines.at(-1), 'error Reminder job (log-only) error: redis down')
    }
    const after = harness()
    await job.runReminderTick(after.options)
    assert.deepStrictEqual(after.lines, [SUMMARY])
  })
  await run('unsupported mode: one line and nothing else', async () => {
    const h = harness({ mode: 'bogus' })
    await job.runReminderTick(h.options)
    assert.deepStrictEqual(h.lines, ['info Reminder job: mode not supported, doing nothing'])
    assert.strictEqual(h.finds.length, 0)
    assert.deepStrictEqual(h.locks, [])
    assert.ok(['log', 'send'].includes(job.REMINDER_JOB_MODE))
  })
  await run('real candidates code and default lock: the only query is one SELECT with both exclusions', async () => {
    const queries = []
    const h = harness({ db: { query: async (text) => { queries.push(text); return { rows: [row()] } } } })
    delete h.options.findReminderCandidates
    delete h.options.acquireLockByKey
    delete h.options.releaseLockByKey
    await job.runReminderTick(h.options)
    assert.deepStrictEqual(h.lines, ['info Reminder job (log-only): candidates 1, send 1, wait 0, skip 0, reasons {due: 1}'])
    assert.strictEqual(queries.length, 1)
    assert.match(queries[0].trim(), /^SELECT/)
    assert.ok(!/\b(INSERT|UPDATE|DELETE)\b/.test(queries[0]))
    assert.match(queries[0], /n\.type = 'reminder_24h' AND n\.status = 'sent'/)
    assert.match(queries[0], /r\.booking_id = b\.id AND r\.type = 'reminder'\s*\)/)
    assert.deepStrictEqual(defaultLock, [ACQUIRE, ['release', 'reminder:job:lock', 'default-token']])
  })
  await run('startReminderJob registers once, every 5 minutes IST, and runs no tick', async () => {
    const scheduled = []
    const h = harness()
    h.options.cron = { schedule: (...args) => scheduled.push(args) }
    job.startReminderJob(h.options)
    job.startReminderJob(h.options)
    await new Promise((resolve) => setImmediate(resolve))
    assert.strictEqual(scheduled.length, 1)
    assert.strictEqual(scheduled[0][0], '*/5 * * * *')
    assert.deepStrictEqual(scheduled[0][2], { timezone: 'Asia/Kolkata' })
    assert.strictEqual(h.finds.length, 0)
    assert.deepStrictEqual(h.locks, [])
    assert.deepStrictEqual(h.lines, ['info Reminder job (log-only) started (every 5 minutes IST, sends nothing)'])
    await scheduled[0][1]()
    assert.strictEqual(h.lines.at(-1), SUMMARY)
  })
  await run('no log line holds a long number, id, phone or name', () => {
    assert.ok(everyLine.length > 8)
    for (const line of everyLine) {
      assert.ok(!/\d{7,}/.test(line), 'long number')
      for (const value of Object.values(FAKE)) assert.ok(!line.includes(value), 'test value in a log line')
    }
  })
  // Guard: the old 08:00 cron and the all-clinics send mode must never be on together (that would remind patients twice)
  await run('guard: all clinics only when the old 08:00 reminder cron is not registered', () => {
    const scheduler = fs.readFileSync(require.resolve('../src/modules/notification/notification.scheduler'), 'utf8')
    // A call on a line of its own; the function definition and commented-out lines do not match
    const oldCronRegistered = /^[ \t]*schedule24HourReminders\(\)[ \t]*;?[ \t]*\r?$/m.test(scheduler)
    assert.ok(!(job.REMINDER_SEND_ALL_TENANTS === true && oldCronRegistered), 'old 08:00 cron registered while all clinics are on')
  })
  await run('guard: all clinics only in send mode', () => {
    assert.ok(typeof job.REMINDER_SEND_ALL_TENANTS === 'boolean')
    assert.ok(!(job.REMINDER_SEND_ALL_TENANTS === true && job.REMINDER_JOB_MODE !== 'send'), 'all clinics on but the mode is not send')
  })
  await run('the doctor-availability reset is still scheduled', () => {
    const scheduler = fs.readFileSync(require.resolve('../src/modules/notification/notification.scheduler'), 'utf8')
    assert.match(scheduler, /^[ \t]*resetDoctorAvailability\(\)[ \t]*;?[ \t]*\r?$/m)
  })
  await run('log mode called no claim, mark, release, sweep or send function', () => {
    assert.deepStrictEqual(forbidden, [])
    const source = fs.readFileSync(require.resolve('../src/modules/notification/reminder.job'), 'utf8')
    assert.ok(!/require\([^)]*(whatsapp|notification\.scheduler)/.test(source))
  })

  console.log(`\nTZ=${process.env.TZ || '(not set)'} offsetMinutes=${new Date(2026, 11, 4).getTimezoneOffset()}: ${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main()
