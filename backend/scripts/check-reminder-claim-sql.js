// Parses the SQL of reminder.claim.js against the real database with PREPARE. Nothing is executed, read or written:
// every PREPARE is inside BEGIN READ ONLY and rolled back. Prints the function name and OK or the error only.
// Run from backend/ with a read-only session: PGOPTIONS='-c default_transaction_read_only=on' node scripts/check-reminder-claim-sql.js
const path = require('path')
require('dotenv').config({ path: path.join(__dirname, '../.env') })
const claim = require('../src/modules/notification/reminder.claim')

const ZERO = '00000000-0000-0000-0000-000000000000'
const CALLS = [
  ['claimReminder', (db) => claim.claimReminder(db, { tenantId: ZERO, bookingId: ZERO, customerId: ZERO, scheduledAtUtc: '2000-01-01T00:00:00Z' })],
  ['markReminderSent', (db) => claim.markReminderSent(db, ZERO, 'dummy')],
  ['markReminderFailed', (db) => claim.markReminderFailed(db, ZERO, 'dummy')],
  ['markReminderUnknown', (db) => claim.markReminderUnknown(db, ZERO, 'dummy')],
  ['releaseReminderClaim', (db) => claim.releaseReminderClaim(db, ZERO)],
  ['sweepStaleClaims', (db) => claim.sweepStaleClaims(db)]
]

// The SQL each function sends, taken with a fake db that only records it
async function captureStatements() {
  const statements = []
  for (const [name, call] of CALLS) {
    const texts = []
    await call({ query: async (text) => { texts.push(text); return { rows: [], rowCount: 0 } } })
    if (texts.length !== 1) throw new Error(`${name} sent ${texts.length} statements`)
    statements.push({ name, text: texts[0] })
  }
  return statements
}

async function main() {
  const statements = await captureStatements()
  const pool = require('../src/config/database')
  const client = await pool.connect()
  let bad = 0
  try {
    const session = await client.query('SHOW default_transaction_read_only')
    if (session.rows[0].default_transaction_read_only !== 'on') throw new Error('the session is not read-only: nothing was checked')
    console.log('session read-only: on')
    for (const [index, { name, text }] of statements.entries()) {
      await client.query('BEGIN READ ONLY')
      try {
        await client.query(`PREPARE reminder_check_${index} AS ${text}`)
        console.log(`${name}: OK`)
      } catch (err) {
        bad++
        console.log(`${name}: ${err.code || ''} ${String(err.message).slice(0, 200)}`)
      } finally {
        await client.query('ROLLBACK')
      }
    }
    await client.query('DEALLOCATE ALL')
  } finally {
    client.release(true)
    await pool.end()
  }
  return bad
}

main()
  .then((bad) => process.exit(bad ? 1 : 0))
  .catch((err) => {
    console.log(`CHECK stopped: ${err.code || err.name}: ${String(err.message).slice(0, 200)}`)
    process.exit(1)
  })
