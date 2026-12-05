// Every 5 minutes: find reminder candidates, decide, and LOG THE COUNTS. It sends nothing and claims nothing: the only
// database access is the candidates SELECT. The 08:00 job in notification.scheduler.js still does the sending.
// Importing this file loads no database, Redis, logger or sender: the real defaults are required when first used.
// Logger calls take ONE string (the logger drops a second argument).
const candidates = require('./reminder.candidates')

const REMINDER_JOB_MODE = 'log' // only 'log' is implemented

const SCHEDULE = '*/5 * * * *'
const LOCK_KEY = 'reminder:job:lock'
const LOCK_SECONDS = 240
const PREFIX = 'Reminder job (log-only)'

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
  return `${PREFIX}: candidates ${decided.length}, send ${actions.send}, wait ${actions.wait}, skip ${actions.skip}, reasons {${listed}}`
}

// An error message can quote a value from a query: ids and long numbers are masked before it is cut
function errorLine(err) {
  const message = String((err && err.message) || err)
    .replace(/\s+/g, ' ')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '#')
    .replace(/\d{7,}/g, '#')
    .slice(0, 100)
  const code = err && err.code ? `${String(err.code).slice(0, 40)} ` : ''
  return `${PREFIX} error: ${code}${message}`
}

// Never throws: it is the cron callback
async function runReminderTick(options = {}) {
  const logger = options.logger || require('../../utils/logger')
  const mode = options.mode || REMINDER_JOB_MODE
  if (mode !== 'log') {
    logger.info('Reminder job: mode not supported, doing nothing')
    return
  }
  if (running) {
    logger.info(`${PREFIX}: skipped, previous tick still running`)
    return
  }
  running = true

  const acquire = options.acquireLockByKey || ((key, seconds) => lockHelpers().acquireLockByKey(key, seconds))
  const release = options.releaseLockByKey || ((key, token) => lockHelpers().releaseLockByKey(key, token))
  let token = null
  try {
    // null when the lock is held or Redis is unavailable: no lock, no run
    token = await acquire(LOCK_KEY, LOCK_SECONDS)
    if (!token) {
      logger.info(`${PREFIX}: skipped, lock held`)
      return
    }
    const db = options.db || require('../../config/database')
    const now = options.now ? options.now() : new Date()
    const find = options.findReminderCandidates || candidates.findReminderCandidates
    const decide = options.decideReminders || candidates.decideReminders
    logger.info(summaryLine(decide(await find(db, now), now)))
  } catch (err) {
    logger.error(errorLine(err))
  } finally {
    try {
      if (token) await release(LOCK_KEY, token)
    } catch (err) {
      logger.error(errorLine(err))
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
  logger.info(`${PREFIX} started (every 5 minutes IST, sends nothing)`)
}

module.exports = { runReminderTick, startReminderJob, REMINDER_JOB_MODE, LOCK_KEY, LOCK_SECONDS }
