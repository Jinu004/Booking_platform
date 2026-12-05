// Pause flags for the reminder sender, kept in Redis with a time-to-live. Fail closed: when Redis cannot be asked,
// isPaused says true (do not send). Neither function throws. Importing this file loads no Redis or logger.
const REDIS_TIMEOUT_MS = 1500

const keyOf = (scope, id) => {
  if (scope === 'global') return 'reminder_pause:global'
  if (scope === 'tenant' && id) return `reminder_pause:tenant:${id}`
  return null
}

// A disconnected node-redis client queues commands without end, so readiness is checked first and every call is timed
async function ask(redis, command) {
  if (!redis.isReady) throw new Error('redis not ready')
  let timer
  try {
    return await Promise.race([
      command(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('redis timeout')), REDIS_TIMEOUT_MS) })
    ])
  } finally {
    clearTimeout(timer)
  }
}

const defaults = (deps) => ({
  redis: deps.redis || require('../../config/redis'),
  logger: deps.logger || require('../../utils/logger')
})
const reasonOf = (err) => String((err && err.message) || 'error').slice(0, 80)

async function isPaused(scope, id, deps = {}) {
  const { redis, logger } = defaults(deps)
  const key = keyOf(scope, id)
  if (!key) return true
  try {
    return (await ask(redis, () => redis.get(key))) !== null
  } catch (err) {
    logger.warn(`REMINDER_PAUSE_CHECK_FAILED scope=${scope} result=paused ${reasonOf(err)}`)
    return true
  }
}

// true when the flag was stored
async function setPause(scope, id, minutes, deps = {}) {
  const { redis, logger } = defaults(deps)
  const key = keyOf(scope, id)
  if (!key || !Number.isInteger(minutes) || minutes < 1) return false
  try {
    await ask(redis, () => redis.set(key, '1', { EX: minutes * 60 }))
    return true
  } catch (err) {
    logger.warn(`REMINDER_PAUSE_SET_FAILED scope=${scope} ${reasonOf(err)}`)
    return false
  }
}

module.exports = { isPaused, setPause }
