// Read-only dry run of the reminder candidates. Prints COUNTS ONLY: no phone, name, booking id or message text.
// Nothing is sent and nothing is written to the database.
// Run from backend/: node scripts/reminder-dry-run.js
const path = require('path')
require('dotenv').config({ path: path.join(__dirname, '../.env') })
const pool = require('../src/config/database')
const { findReminderCandidates, decideReminders } = require('../src/modules/notification/reminder.candidates')
const { istDates } = require('../src/modules/notification/reminder.due')

function countBy(items, keyOf) {
  const counts = {}
  for (const item of items) counts[keyOf(item)] = (counts[keyOf(item)] || 0) + 1
  return Object.entries(counts).sort(([a], [b]) => a.localeCompare(b))
}

async function main() {
  const now = new Date()
  const { today, tomorrow } = istDates(now)
  const decided = decideReminders(await findReminderCandidates(pool, now), now)

  console.log(`DRY RUN at ${now.toISOString()} (IST dates ${today} and ${tomorrow})`)
  console.log(`candidates: ${decided.length}`)
  console.log('by action and reason:')
  for (const [key, count] of countBy(decided, (r) => `${r.decision.action} ${r.decision.reason}`)) console.log(`  ${key}: ${count}`)
  console.log('by tenant:')
  for (const [key, count] of countBy(decided, (r) => String(r.tenant_id).slice(0, 8))) console.log(`  ${key}: ${count}`)
}

main()
  .then(() => pool.end())
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(`DRY RUN failed: ${err.code || err.name}: ${String(err.message).slice(0, 200)}`)
    process.exit(1)
  })
