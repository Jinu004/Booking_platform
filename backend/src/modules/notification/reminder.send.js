// Sends ONE reminder for a booking decided 'send': claim, re-check, build, send once, record. Never throws, never retries.
// The message is the one the 08:00 job in notification.scheduler.js sends. Importing this file loads no database, logger
// or sender: the real defaults are required only when used. Nothing here logs or returns a phone, name, id or message text.
const { formatReminderWhen } = require('./reminder.format')
const { slotMinutes, computeReminderDue } = require('./reminder.due')

const TEMPLATE_NAME = 'appointment_reminder_v2_'
const TEMPLATE_LANGUAGE = 'en'

// One fresh row just before sending. $1 = booking, $2 = tenant. "Can send" mirrors reminder.candidates.js.
const RECHECK_SQL = `
  SELECT to_char(b.booking_date, 'YYYY-MM-DD') AS booking_date,
         b.slot_time,
         b.token_number,
         b.status,
         b.booking_type,
         b.source,
         -- UTC wall-clock marked Z, as in reminder.candidates.js
         to_char(b.created_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at_utc,
         (b.arrived_at IS NOT NULL OR EXISTS (
            SELECT 1 FROM clinic_tokens ct
            WHERE ct.booking_id = b.id AND ct.tenant_id = b.tenant_id AND ct.status IN ('arrived', 'in_progress')
         )) AS arrived,
         EXISTS (
            SELECT 1 FROM notifications n
            WHERE n.booking_id = b.id AND n.type = 'reminder_24h' AND n.status = 'sent'
         ) AS already_reminded,
         c.phone,
         t.name AS clinic_name,
         t.status AS tenant_status,
         (COALESCE(t.whatsapp_phone_number_id ~ '^[0-9]{8,20}$', false) AND (
            COALESCE(t.whatsapp_access_token_enc, '') <> ''
            OR EXISTS (
              SELECT 1 FROM tenant_configs tc
              WHERE tc.tenant_id = t.id AND tc.key = 'platform_token_allowed' AND tc.value = 'true'
            )
         )) AS can_send
  FROM bookings b
  JOIN tenants t ON t.id = b.tenant_id
  LEFT JOIN customers c ON c.id = b.customer_id
  WHERE b.id = $1 AND b.tenant_id = $2`

// '2026-12-05 09:00' (IST) to the real moment. Anything else gives an invalid Date, which claimReminder refuses.
const istToDate = (dueAtIst) => new Date(`${String(dueAtIst).replace(' ', 'T')}:00+05:30`)

const isRealDate = (text) => {
  const ms = Date.parse(`${text}T00:00:00Z`)
  return /^\d{4}-\d{2}-\d{2}$/.test(String(text)) && !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === text
}

const defaultIsValidPhone = (phone) => {
  const { classifyRecipient } = require('../campaign/campaign.service')
  return classifyRecipient({ phone, marketingConsent: 'all' }).status === 'pending'
}

// Why this booking must not be sent now, or null
function refusal(fresh, candidate, isValidPhone) {
  if (!fresh) return 'booking_gone'
  if (!['pending', 'confirmed'].includes(fresh.status)) return 'status'
  if (fresh.arrived) return 'arrived'
  if (fresh.booking_date !== candidate.booking_date || (fresh.slot_time ?? null) !== (candidate.slot_time ?? null)) return 'changed'
  if (fresh.already_reminded) return 'already_reminded'
  if (fresh.tenant_status !== 'active') return 'tenant_inactive'
  if (!fresh.can_send) return 'cannot_send'
  if (!fresh.phone) return 'no_phone'
  if (!isValidPhone(fresh.phone)) return 'bad_phone'
  if (!isRealDate(fresh.booking_date)) return 'bad_date'
  if (String(fresh.slot_time ?? '').trim() && slotMinutes(fresh.slot_time) === null) return 'bad_time'
  return null
}

// The same body parameters, in the same order, as the 08:00 job
function buildComponents(booking, when) {
  return [
    {
      type: 'body',
      parameters: [
        { type: 'text', text: booking.clinic_name },
        { type: 'text', text: when }
      ]
    }
  ]
}

// Why nothing left the server, as a short tag (the error text itself is never kept)
function notSentTag(err) {
  const message = String(err?.message || '')
  if (/sender context|Phone Number ID/i.test(message)) return 'no_phone_id'
  if (err?.name === 'TypeError' && /replace/.test(message)) return 'no_phone'
  return 'other'
}

/**
 * Pure. The adapter and runAsTenant pass the sender's error through unchanged.
 * @returns {{ result: 'released'|'failed'|'unknown', code: string, pause: { scope: string, minutes: number }|null }}
 */
function classifySendError(err, rules = require('./reminder.job')) {
  // No token: nothing was sent and the cause is usually temporary, so the booking is freed and the clinic paused
  if (err?.code === 'NO_TENANT_TOKEN' || err?.name === 'NO_TENANT_TOKEN') {
    return { result: 'released', code: 'no_token', pause: { scope: 'tenant', minutes: rules.TENANT_PAUSE_MINUTES } }
  }
  if (err?.response) {
    const metaCode = err.response.data?.error?.code
    // An answer with no Meta code (for example a gateway page) is recorded by its HTTP status. From 500 up the message may
    // still have been processed.
    if (!/^\d{1,9}$/.test(String(metaCode))) {
      const status = Number(err.response.status) || 0
      return { result: status >= 500 ? 'unknown' : 'failed', code: `http_${status || 'none'}`, pause: null }
    }
    const code = String(metaCode)
    if (rules.GLOBAL_PAUSE_CODES.map(String).includes(code)) {
      return { result: 'released', code, pause: { scope: 'global', minutes: rules.GLOBAL_PAUSE_MINUTES } }
    }
    if (rules.TENANT_PAUSE_CODES.map(String).includes(code)) {
      return { result: 'released', code, pause: { scope: 'tenant', minutes: rules.TENANT_PAUSE_MINUTES } }
    }
    return { result: 'failed', code, pause: null }
  }
  // The request may have reached Meta
  if (err?.isAxiosError) return { result: 'unknown', code: 'timeout_or_network', pause: null }
  return { result: 'failed', code: `not_sent_${notSentTag(err)}`, pause: null }
}

/**
 * @param {object} options - { db, candidate (a decided row from decideReminders), now?, clock? (ms, read just before sending),
 *                            logger?, claim?, runAsTenant?, sendTemplateMessage?, extractWamid?, isValidPhone? }
 * @returns {Promise<{ result: 'sent'|'failed'|'unknown'|'released'|'skipped', code: string|null, pause?: object }>}
 */
async function sendOneReminder(options) {
  const { db, candidate } = options
  let claim
  let logger
  let id

  const note = (text) => {
    try { logger.error(text) } catch (_) { /* logging must never change the outcome */ }
  }
  // Records an outcome on the claim. If that does not work the claim stays, and the stale-claim sweep marks it unknown.
  const record = async (what, write) => {
    try {
      if (await write()) return
    } catch (_) { /* reported below */ }
    note(`REMINDER_CLAIM_NOT_UPDATED step=${what} result=claim_left`)
  }
  const release = async (code) => {
    await record('release', () => claim.releaseReminderClaim(db, id))
    return { result: 'released', code }
  }

  // a) Claim first
  try {
    logger = options.logger || require('../../utils/logger')
    claim = options.claim || require('./reminder.claim')
    const taken = await claim.claimReminder(db, {
      tenantId: candidate.tenant_id,
      bookingId: candidate.booking_id,
      customerId: candidate.customer_id ?? null,
      scheduledAtUtc: istToDate(candidate.decision?.dueAtIst)
    })
    if (!taken.claimed) return { result: 'skipped', code: 'already_claimed' }
    id = taken.id
  } catch (_) {
    return { result: 'skipped', code: 'claim_error' }
  }

  // b) and c) Re-check, then build. Nothing has been sent, so every problem here releases the claim.
  let phone
  let components
  let runAsTenant
  let sendTemplateMessage
  try {
    const rows = (await db.query(RECHECK_SQL, [candidate.booking_id, candidate.tenant_id])).rows
    const fresh = rows[0]
    const reason = refusal(fresh, candidate, options.isValidPhone || defaultIsValidPhone)
    if (reason) return await release(reason)
    const when = formatReminderWhen(fresh, options.now || new Date())
    if (when === 'today') return await release('bad_date')
    phone = fresh.phone
    components = buildComponents(fresh, when)
    runAsTenant = options.runAsTenant || require('../channel/whatsapp/senderContext').runAsTenant
    sendTemplateMessage = options.sendTemplateMessage || require('../channel/whatsapp/whatsapp.adapter').sendTemplateMessage
    // The decision was made when the tick started: the time rules are applied again to the fresh row, as of now
    const timing = computeReminderDue({
      ...fresh,
      createdAtUtc: fresh.created_at_utc,
      now: new Date((options.clock || Date.now)())
    })
    if (timing.action !== 'send') return await release(`timing_${timing.reason}`)
  } catch (_) {
    return release('recheck_error')
  }

  // d) Send once
  let response
  try {
    response = await runAsTenant(candidate.tenant_id, () => sendTemplateMessage(phone, TEMPLATE_NAME, TEMPLATE_LANGUAGE, components))
  } catch (err) {
    // f) Failure
    let outcome
    try {
      outcome = classifySendError(err, options.rules)
    } catch (_) {
      outcome = { result: 'unknown', code: 'unclassified', pause: null }
    }
    if (outcome.result === 'released') await record('release', () => claim.releaseReminderClaim(db, id))
    else if (outcome.result === 'unknown') await record('unknown', () => claim.markReminderUnknown(db, id, outcome.code))
    else await record('failed', () => claim.markReminderFailed(db, id, outcome.code))
    return { result: outcome.result, code: outcome.code, ...(outcome.pause ? { pause: outcome.pause } : {}) }
  }

  // e) Success. From here the claim is never released and nothing is sent again.
  let wamid = null
  try {
    const extract = options.extractWamid || require('../channel/whatsapp/whatsapp.meta').extractWamid
    wamid = extract(response) || null
  } catch (_) { /* the send still counts */ }
  await record('sent', () => claim.markReminderSent(db, id, wamid))
  return { result: 'sent', code: null }
}

module.exports = { sendOneReminder, classifySendError, TEMPLATE_NAME, TEMPLATE_LANGUAGE }
