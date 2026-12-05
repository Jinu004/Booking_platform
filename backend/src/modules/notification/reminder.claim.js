// Claim-first bookkeeping for reminders: claim a booking, send, then record the outcome. Needs migration 047.
// Each function takes a db with query(text, params). No database, network or app imports; nothing here sends.
// Status values of a type 'reminder' row: claimed, sent, failed, unknown.
// A booking that has ANY row of type 'reminder' is never reminded again, except when its claim is released because
// nothing was sent. 'failed' and 'unknown' are never retried.
// Every statement is limited to type 'reminder', so old 'reminder_24h' rows and other types are never touched.
// Times are written with SQL NOW(), as notification.scheduler.js does (the database timezone is UTC).

const STALE_CLAIM_MINUTES = 15
const MAX_CODE_LENGTH = 40

// A timestamp without time zone drops any offset, and pg writes a Date in the process timezone: so the UTC wall-clock
// text is built here. Takes a Date or an ISO string ending in Z.
function toUtcWallClock(value) {
  const isUtcText = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/.test(value)
  const date = value instanceof Date ? value : new Date(isUtcText ? value : NaN)
  if (Number.isNaN(date.getTime())) throw new TypeError('scheduledAtUtc must be a Date or an ISO string ending in Z')
  return date.toISOString().slice(0, 23).replace('T', ' ')
}

// A short code only: objects (including errors) and empty values become 'unknown_error'
function shortCode(value) {
  const text = typeof value === 'string' || Number.isFinite(value) ? String(value).trim() : ''
  return text.slice(0, MAX_CODE_LENGTH) || 'unknown_error'
}

// A database error is not caught: the caller must not send when the claim failed
async function claimReminder(db, { tenantId, bookingId, customerId, scheduledAtUtc }) {
  // The unique index does not compare NULLs, so a claim without a booking would never conflict
  if (!bookingId) throw new TypeError('bookingId is required')
  const result = await db.query(
    `INSERT INTO notifications
       (tenant_id, booking_id, customer_id, type, channel, status, scheduled_at, claimed_at, attempts)
     VALUES ($1, $2, $3, 'reminder', 'whatsapp', 'claimed', $4, NOW(), 1)
     ON CONFLICT (booking_id) WHERE type = 'reminder' DO NOTHING
     RETURNING id`,
    [tenantId, bookingId, customerId, toUtcWallClock(scheduledAtUtc)]
  )
  const row = result.rows[0]
  return row ? { claimed: true, id: row.id } : { claimed: false, id: null }
}

async function markReminderSent(db, id, waMessageId) {
  const result = await db.query(
    `UPDATE notifications SET status = 'sent', sent_at = NOW(), wa_message_id = $2
     WHERE id = $1 AND type = 'reminder' AND status = 'claimed'`,
    [id, typeof waMessageId === 'string' && waMessageId ? waMessageId : null]
  )
  return result.rowCount === 1
}

async function closeClaim(db, id, status, code) {
  const result = await db.query(
    `UPDATE notifications SET status = $2, error_code = $3
     WHERE id = $1 AND type = 'reminder' AND status = 'claimed'`,
    [id, status, shortCode(code)]
  )
  return result.rowCount === 1
}

const markReminderFailed = (db, id, errorCode) => closeClaim(db, id, 'failed', errorCode)

// For a send whose outcome is not certain (timeout, no Meta error code)
const markReminderUnknown = (db, id, reason) => closeClaim(db, id, 'unknown', reason)

// Only for a claim where NOTHING was sent (pause code, per-run cap, booking cancelled or changed just before sending):
// the booking can then be reminded by a later run
async function releaseReminderClaim(db, id) {
  const result = await db.query(
    `DELETE FROM notifications
     WHERE id = $1 AND type = 'reminder' AND status = 'claimed' AND wa_message_id IS NULL`,
    [id]
  )
  return result.rowCount === 1
}

// A claim left open by a run that stopped: it may or may not have been sent
async function sweepStaleClaims(db, minutes = STALE_CLAIM_MINUTES) {
  if (!Number.isInteger(minutes) || minutes < 1) throw new TypeError('minutes must be a positive whole number')
  const result = await db.query(
    `UPDATE notifications SET status = 'unknown', error_code = 'stale_claim'
     WHERE type = 'reminder' AND status = 'claimed' AND claimed_at < NOW() - make_interval(mins => $1::int)`,
    [minutes]
  )
  return result.rowCount
}

module.exports = {
  claimReminder,
  markReminderSent,
  markReminderFailed,
  markReminderUnknown,
  releaseReminderClaim,
  sweepStaleClaims,
  STALE_CLAIM_MINUTES
}
