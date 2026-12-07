// Every 5 minutes: find reminder candidates and decide.
//   mode 'log':  log the counts. Nothing is written or sent: the only database access is the candidates SELECT.
//   mode 'send' (current): send the due ones for eligible clinics through reminder.send.js (claim first).
// The old 08:00 job in notification.scheduler.js is no longer scheduled: this job does all the reminder sending.
// Importing this file loads no database, Redis, logger or sender: the real defaults are required when first used.
// Logger calls take ONE string (the logger drops a second argument).
const candidates = require('./reminder.candidates')

// ---- Switches and limits -------------------------------------------------------------------------------------------
const REMINDER_JOB_MODE = 'send'         // 'log' or 'send'
const REMINDER_TEST_TENANT_IDS = ['262467ed-7cf3-418b-b46c-6038540f9260'] // full tenant ids that may be sent to in send mode
const REMINDER_SEND_ALL_TENANTS = true   // true: every tenant is eligible; false: only the list above
const MAX_SENDS_PER_TICK = 25
const TICK_TIME_BUDGET_SECONDS = 270     // no new send is started after this long in one tick
const LOCK_TTL_SECONDS = 600             // send mode (log mode keeps LOG_LOCK_SECONDS)
const STALE_CLAIM_MINUTES = 15
const GLOBAL_PAUSE_MINUTES = 30
const TENANT_PAUSE_MINUTES = 60
const GLOBAL_PAUSE_CODES = [130429, 131048, 131031, 190]
const TENANT_PAUSE_CODES = [132001]
// --------------------------------------------------------------------------------------------------------------------

const SCHEDULE = '*/5 * * * *'
const LOCK_KEY = 'reminder:job:lock'
const LOG_LOCK_SECONDS = 240
const LABELS = { log: 'Reminder job (log-only)', send: 'Reminder job (send)' }

// campaign.sender also loads the WhatsApp sender, so only its two lock functions are taken, and only when a tick runs
const lockHelpers = () => require('../campaign/campaign.sender')

let running = false
let started = false

function summaryLine(decided) {
  const actions = { send: 0, wait: 0, skip: 0 }
  const reasons = {}
  for (const { decision } of decided) {
    actions[decision.action]++
    reasons[decision.reason] = (reasons[decision.reason] || 0) + 1
  }
  const listed = Object.keys(reasons).sort().map((reason) => `${reason}: ${reasons[reason]}`).join(', ')
  return `${LABELS.log}: candidates ${decided.length}, send ${actions.send}, wait ${actions.wait}, skip ${actions.skip}, reasons {${listed}}`
}

// An error message can quote a value from a query: ids and long numbers are masked before it is cut
function errorLine(err, label = LABELS.log) {
  const message = String((err && err.message) || err)
    .replace(/\s+/g, ' ')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '#')
    .replace(/\d{7,}/g, '#')
    .slice(0, 100)
  const code = err && err.code ? `${String(err.code).slice(0, 40)} ` : ''
  return `${label} error: ${code}${message}`
}

const shortTag = (value) => String(value ?? 'none').replace(/[^A-Za-z0-9_]/g, '').replace(/\d{7,}/g, '').slice(0, 40) || 'none'

// One tick of send mode. Sends are made one at a time; every outcome is only counted.
async function sendTick(options, db, now, logger, startedAt) {
  const sweep = options.sweepStaleClaims || require('./reminder.claim').sweepStaleClaims
  await sweep(db, STALE_CLAIM_MINUTES)

  const find = options.findReminderCandidates || candidates.findReminderCandidates
  const decide = options.decideReminders || candidates.decideReminders
  const decided = decide(await find(db, now), now)

  const allTenants = options.sendAllTenants ?? REMINDER_SEND_ALL_TENANTS
  const testTenants = options.testTenantIds || REMINDER_TEST_TENANT_IDS
  const eligible = decided.filter((c) => c.decision.action === 'send' && (allTenants === true || testTenants.includes(c.tenant_id)))

  const sendOne = options.sendOneReminder || require('./reminder.send').sendOneReminder
  const isPaused = options.isPaused || require('./reminder.pause').isPaused
  const setPause = options.setPause || require('./reminder.pause').setPause
  const delay = options.delay || require('../../utils/delay').shortDelay
  const clock = options.clock || Date.now
  const outOfTime = () => clock() - startedAt >= TICK_TIME_BUDGET_SECONDS * 1000

  const counts = { sent: 0, failed: 0, unknown: 0, released: 0, skipped: 0, paused: 0 }
  // Tenants paused during this tick, kept here too in case the flag could not be stored
  const pausedNow = new Set()
  let processed = 0

  for (let i = 0; i < eligible.length; i++) {
    if (processed >= MAX_SENDS_PER_TICK || outOfTime()) break
    const candidate = eligible[i]
    if (await isPaused('global')) {
      counts.paused += eligible.length - i
      break
    }
    if (pausedNow.has(candidate.tenant_id) || await isPaused('tenant', candidate.tenant_id)) {
      counts.paused++
      continue
    }
    if (processed > 0) {
      await delay()
      if (outOfTime()) break
    }
    processed++
    const outcome = await sendOne({ db, candidate, now, clock, logger })
    counts[outcome.result]++
    if (outcome.result === 'failed' || outcome.result === 'unknown' || outcome.pause) {
      logger.info(`${LABELS.send}: failed code=${shortTag(outcome.code)} result=${shortTag(outcome.result)}`)
    }
    if (!outcome.pause) continue
    const global = outcome.pause.scope === 'global'
    if (!global) pausedNow.add(candidate.tenant_id)
    await setPause(outcome.pause.scope, global ? undefined : candidate.tenant_id, outcome.pause.minutes)
    if (global) {
      counts.paused += eligible.length - i - 1
      break
    }
  }

  const listed = Object.entries(counts).map(([name, count]) => `${name} ${count}`).join(', ')
  logger.info(`${LABELS.send}: candidates ${decided.length}, eligible ${eligible.length}, ${listed}`)
}

// Never throws: it is the cron callback
async function runReminderTick(options = {}) {
  const logger = options.logger || require('../../utils/logger')
  const mode = options.mode || REMINDER_JOB_MODE
  const label = LABELS[mode]
  if (!label) {
    logger.info('Reminder job: mode not supported, doing nothing')
    return
  }
  if (running) {
    logger.info(`${label}: skipped, previous tick still running`)
    return
  }
  running = true

  const clock = options.clock || Date.now
  const acquire = options.acquireLockByKey || ((key, seconds) => lockHelpers().acquireLockByKey(key, seconds))
  const release = options.releaseLockByKey || ((key, token) => lockHelpers().releaseLockByKey(key, token))
  const redisReady = options.isRedisReady || (() => require('../../config/redis').isReady)
  let token = null
  try {
    const startedAt = clock()
    // null when the lock is held or Redis is unavailable: no lock, no run
    token = await acquire(LOCK_KEY, mode === 'send' ? LOCK_TTL_SECONDS : LOG_LOCK_SECONDS)
    if (!token) {
      if (redisReady()) logger.info(`${label}: skipped, lock held`)
      else logger.warn(`${label}: skipped, Redis unavailable`)
      return
    }
    const db = options.db || require('../../config/database')
    const now = options.now ? options.now() : new Date()
    if (mode === 'send') {
      await sendTick(options, db, now, logger, startedAt)
      return
    }
    const find = options.findReminderCandidates || candidates.findReminderCandidates
    const decide = options.decideReminders || candidates.decideReminders
    logger.info(summaryLine(decide(await find(db, now), now)))
  } catch (err) {
    logger.error(errorLine(err, label))
  } finally {
    try {
      if (token) await release(LOCK_KEY, token)
    } catch (err) {
      logger.error(errorLine(err, label))
    }
    running = false
  }
}

// Registers the schedule once. No tick runs now.
function startReminderJob(options = {}) {
  if (started) return
  const cron = options.cron || require('node-cron')
  const logger = options.logger || require('../../utils/logger')
  cron.schedule(SCHEDULE, () => runReminderTick(options), { timezone: 'Asia/Kolkata' })
  started = true
  const mode = options.mode || REMINDER_JOB_MODE
  const everyone = (options.sendAllTenants ?? REMINDER_SEND_ALL_TENANTS) === true
  const note = mode === 'log' ? ', sends nothing' : (everyone ? ', send mode on for all clinics' : ', send mode on for the test clinics only')
  logger.info(`${LABELS[mode] || 'Reminder job'} started (every 5 minutes IST${note})`)
}

module.exports = {
  runReminderTick,
  startReminderJob,
  LOCK_KEY,
  REMINDER_JOB_MODE,
  REMINDER_TEST_TENANT_IDS,
  REMINDER_SEND_ALL_TENANTS,
  MAX_SENDS_PER_TICK,
  TICK_TIME_BUDGET_SECONDS,
  LOCK_TTL_SECONDS,
  LOG_LOCK_SECONDS,
  STALE_CLAIM_MINUTES,
  GLOBAL_PAUSE_MINUTES,
  TENANT_PAUSE_MINUTES,
  GLOBAL_PAUSE_CODES,
  TENANT_PAUSE_CODES
}
