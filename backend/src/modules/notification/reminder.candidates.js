// Which bookings could get a reminder now, and the decision for each. Read only: one SELECT, no writes, no locks, no sending.
// The rows hold the patient's phone for internal use: never log or print it.
// Importing this file loads no database or config: the phone check is required only when it is first used.
const { computeReminderDue, istDates } = require('./reminder.due')

// $1 = today, $2 = tomorrow (IST dates worked out in JavaScript; the database clock is not used).
// "Can send" mirrors senderContext.js and whatsapp.meta.js: a valid phone number id, and the clinic's own token or
// platform_token_allowed exactly 'true'. A token that fails to decrypt, or an empty platform token, is not detected here.
const CANDIDATES_SQL = `
  SELECT b.id AS booking_id,
         b.tenant_id,
         b.customer_id,
         to_char(b.booking_date, 'YYYY-MM-DD') AS booking_date,
         b.slot_time,
         b.booking_type,
         b.source,
         b.status,
         b.token_number,
         -- timestamp without time zone holding UTC wall-clock (database timezone is UTC): marked Z so it is never read as local
         to_char(b.created_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at_utc,
         (b.arrived_at IS NOT NULL OR EXISTS (
            SELECT 1 FROM clinic_tokens ct
            WHERE ct.booking_id = b.id AND ct.tenant_id = b.tenant_id AND ct.status IN ('arrived', 'in_progress')
         )) AS arrived,
         c.phone,
         t.name AS clinic_name
  FROM bookings b
  JOIN customers c ON c.id = b.customer_id
  JOIN tenants t ON t.id = b.tenant_id
  WHERE b.booking_date IN ($1::date, $2::date)
    AND t.status = 'active'
    AND t.whatsapp_phone_number_id ~ '^[0-9]{8,20}$'
    AND (
      COALESCE(t.whatsapp_access_token_enc, '') <> ''
      OR EXISTS (
        SELECT 1 FROM tenant_configs tc
        WHERE tc.tenant_id = t.id AND tc.key = 'platform_token_allowed' AND tc.value = 'true'
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM notifications n
      WHERE n.booking_id = b.id AND n.type = 'reminder_24h' AND n.status = 'sent'
    )
    AND NOT EXISTS (
      SELECT 1 FROM notifications r
      WHERE r.booking_id = b.id AND r.type = 'reminder'
    )`

async function findReminderCandidates(db, now) {
  const { today, tomorrow } = istDates(now)
  const result = await db.query(CANDIDATES_SQL, [today, tomorrow])
  return result.rows
}

// Phone validity only: 'all' is passed so that classifyRecipient's consent step never excludes anyone
// Required here, not at the top: campaign.service loads config/database when imported.
const hasValidPhone = (phone) => {
  const { classifyRecipient } = require('../campaign/campaign.service')
  return classifyRecipient({ phone, marketingConsent: 'all' }).status === 'pending'
}

// Each candidate with its decision. A booking the rules already skip keeps that reason; otherwise a bad phone skips it.
function decideReminders(candidates, now) {
  return candidates.map((candidate) => {
    let decision = computeReminderDue({ ...candidate, createdAtUtc: candidate.created_at_utc, now })
    if (decision.action !== 'skip' && !hasValidPhone(candidate.phone)) {
      decision = { action: 'skip', reason: 'bad_phone', dueAtIst: decision.dueAtIst }
    }
    return { ...candidate, decision }
  })
}

module.exports = { findReminderCandidates, decideReminders }
