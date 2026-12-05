// Checks the claim functions (reminder.claim.js) with a fake db that only records queries. No database, network or messages.
// Run: node scripts/test-reminder-claim.js
const assert = require('assert')
const claim = require('../src/modules/notification/reminder.claim')

const everyQuery = []
// Returns the programmed results in order and records what it was asked
function fakeDb(...results) {
  const calls = []
  return {
    calls,
    async query(text, params) {
      const call = { text: text.replace(/\s+/g, ' ').trim(), params }
      calls.push(call)
      everyQuery.push(call)
      const next = results.shift()
      if (next instanceof Error) throw next
      return next || { rows: [], rowCount: 0 }
    }
  }
}
const changed = (rowCount) => ({ rows: [], rowCount })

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

const INPUT = { tenantId: 't-1', bookingId: 'b-1', customerId: 'c-1', scheduledAtUtc: new Date('2026-12-05T03:30:00Z') }
const GUARD = /WHERE id = \$1 AND type = 'reminder' AND status = 'claimed'/

async function main() {
  await run('claim: a returned row means claimed', async () => {
    const db = fakeDb({ rows: [{ id: 'n-1' }], rowCount: 1 })
    assert.deepStrictEqual(await claim.claimReminder(db, INPUT), { claimed: true, id: 'n-1' })
    assert.strictEqual(db.calls.length, 1)
  })
  await run('claim: no row means not claimed', async () => {
    assert.deepStrictEqual(await claim.claimReminder(fakeDb(changed(0)), INPUT), { claimed: false, id: null })
  })
  await run('claim: SQL and parameter order', async () => {
    const db = fakeDb()
    await claim.claimReminder(db, INPUT)
    const { text, params } = db.calls[0]
    assert.match(text, /^INSERT INTO notifications \(tenant_id, booking_id, customer_id, type, channel, status, scheduled_at, claimed_at, attempts\)/)
    assert.match(text, /VALUES \(\$1, \$2, \$3, 'reminder', 'whatsapp', 'claimed', \$4, NOW\(\), 1\)/)
    assert.match(text, /ON CONFLICT \(booking_id\) WHERE type = 'reminder' DO NOTHING RETURNING id$/)
    assert.deepStrictEqual(params, ['t-1', 'b-1', 'c-1', '2026-12-05 03:30:00.000'])
  })
  await run('claim: an ISO Z string gives the same UTC wall-clock', async () => {
    const db = fakeDb()
    await claim.claimReminder(db, { ...INPUT, scheduledAtUtc: '2026-12-05T03:30:00Z' })
    assert.strictEqual(db.calls[0].params[3], '2026-12-05 03:30:00.000')
  })
  await run('claim: a bad time or no booking sends no query', async () => {
    const db = fakeDb()
    for (const scheduledAtUtc of [undefined, null, 'soon', '2026-12-05T03:30:00', '2026-12-05 09:00', new Date('nope')]) {
      await assert.rejects(claim.claimReminder(db, { ...INPUT, scheduledAtUtc }), TypeError)
    }
    await assert.rejects(claim.claimReminder(db, { ...INPUT, bookingId: null }), TypeError)
    assert.strictEqual(db.calls.length, 0)
  })
  await run('claim: a database error is rethrown', async () => {
    const boom = new Error('connection lost')
    await assert.rejects(claim.claimReminder(fakeDb(boom), INPUT), (err) => err === boom)
  })

  await run('sent: true for one row, false for none, guarded', async () => {
    const db = fakeDb(changed(1), changed(0))
    assert.strictEqual(await claim.markReminderSent(db, 'n-1', 'wamid.1'), true)
    assert.strictEqual(await claim.markReminderSent(db, 'n-1', 'wamid.1'), false)
    assert.match(db.calls[0].text, /SET status = 'sent', sent_at = NOW\(\), wa_message_id = \$2/)
    assert.match(db.calls[0].text, GUARD)
    assert.deepStrictEqual(db.calls[0].params, ['n-1', 'wamid.1'])
  })
  await run('sent: a message id that is not a string is stored as null', async () => {
    const db = fakeDb(changed(1))
    await claim.markReminderSent(db, 'n-1', { id: 'x' })
    assert.deepStrictEqual(db.calls[0].params, ['n-1', null])
  })

  for (const [name, mark, status] of [['failed', claim.markReminderFailed, 'failed'], ['unknown', claim.markReminderUnknown, 'unknown']]) {
    const stored = async (value) => {
      const db = fakeDb(changed(1))
      await mark(db, 'n-1', value)
      return db.calls[0].params
    }
    await run(`${name}: true for one row, false for none, guarded`, async () => {
      const db = fakeDb(changed(1), changed(0))
      assert.strictEqual(await mark(db, 'n-1', '131049'), true)
      assert.strictEqual(await mark(db, 'n-1', '131049'), false)
      assert.match(db.calls[0].text, GUARD)
      assert.deepStrictEqual(db.calls[0].params, ['n-1', status, '131049'])
    })
    await run(`${name}: long codes are cut to 40, numbers become text, spaces are stripped`, async () => {
      assert.strictEqual((await stored('x'.repeat(100)))[2], 'x'.repeat(40))
      assert.strictEqual((await stored(131049))[2], '131049')
      assert.strictEqual((await stored('  timeout \n'))[2], 'timeout')
    })
    await run(`${name}: empty or non-string input becomes unknown_error`, async () => {
      for (const value of ['', '   ', undefined, null, true, NaN, ['a'], { message: 'secret text' }, new Error('secret text')]) {
        const params = await stored(value)
        assert.deepStrictEqual(params, ['n-1', status, 'unknown_error'])
        assert.ok(params.every((p) => typeof p === 'string' && !p.includes('secret')))
      }
    })
  }

  await run('release: true for one deleted row, false for none', async () => {
    const db = fakeDb(changed(1), changed(0))
    assert.strictEqual(await claim.releaseReminderClaim(db, 'n-1'), true)
    assert.strictEqual(await claim.releaseReminderClaim(db, 'n-1'), false)
  })
  await run('release: deletes one id only, and only an unsent claim', async () => {
    const db = fakeDb(changed(1))
    await claim.releaseReminderClaim(db, 'n-1')
    assert.strictEqual(db.calls[0].text, "DELETE FROM notifications WHERE id = $1 AND type = 'reminder' AND status = 'claimed' AND wa_message_id IS NULL")
    assert.deepStrictEqual(db.calls[0].params, ['n-1'])
  })

  await run('sweep: 15 minutes by default, returns the count, guarded', async () => {
    const db = fakeDb(changed(3))
    assert.strictEqual(await claim.sweepStaleClaims(db), 3)
    const { text, params } = db.calls[0]
    assert.match(text, /SET status = 'unknown', error_code = 'stale_claim'/)
    assert.match(text, /WHERE type = 'reminder' AND status = 'claimed' AND claimed_at < NOW\(\) - make_interval\(mins => \$1::int\)$/)
    assert.deepStrictEqual(params, [15])
  })
  await run('sweep: another number of minutes is passed on; zero or nonsense is refused', async () => {
    const db = fakeDb(changed(0))
    assert.strictEqual(await claim.sweepStaleClaims(db, 45), 0)
    assert.deepStrictEqual(db.calls[0].params, [45])
    for (const minutes of [0, -5, 1.5, '15', null]) await assert.rejects(claim.sweepStaleClaims(db, minutes), TypeError)
    assert.strictEqual(db.calls.length, 1)
  })

  await run("every INSERT, UPDATE and DELETE is limited to type 'reminder'", () => {
    const writes = everyQuery.filter((q) => /^(INSERT|UPDATE|DELETE)/.test(q.text))
    assert.strictEqual(writes.length, everyQuery.length)
    for (const verb of ['INSERT', 'UPDATE', 'DELETE']) assert.ok(writes.some((q) => q.text.startsWith(verb)))
    for (const { text } of writes) {
      assert.ok(text.startsWith('INSERT') ? text.includes("'reminder'") : / WHERE .*type = 'reminder'/.test(text), text)
      assert.ok(!text.includes('reminder_24h'))
    }
  })

  console.log(`\nTZ=${process.env.TZ || '(not set)'} offsetMinutes=${new Date(2026, 11, 4).getTimezoneOffset()}: ${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main()
