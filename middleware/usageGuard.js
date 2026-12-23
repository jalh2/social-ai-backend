const UsageRecord = require('../models/usageRecordModel')
const UsageEvent = require('../models/usageEventModel')
const Script = require('../models/scriptModel')
const ViralScript = require('../models/viralScriptModel')
const DownloadedClip = require('../models/downloadedClipModel')
const { getAllPlans, getPlanById, USAGE_LIMITS_ENFORCED } = require('../config/plans')

const getCurrentPeriodKey = (date = new Date()) => {
  const year = date.getUTCFullYear()
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  return `${year}-${month}`
}

const getStartOfCurrentUtcMonth = (date = new Date()) =>
  new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1, 0, 0, 0))

const DEFAULT_METRICS = {
  apifyCrawls: 0,
  scriptGenerations: 0,
  viralAnalyses: 0,
  thumbnailGenerations: 0,
  clipDownloads: 0
}

/**
 * Computes real current-cycle usage counts from live collections + synced UsageEvents
 * so Plan & Quotas meters stay accurate alongside manual counters.
 */
const computeLiveCycleMetrics = async (userId) => {
  const monthStart = getStartOfCurrentUtcMonth()
  const userFilter = userId ? { $or: [{ userId }, { userId: null }] } : {}

  try {
    const [apifyCount, scriptCount, viralCount, thumbCount, clipCount] = await Promise.all([
      UsageEvent.countDocuments({ category: 'apify', createdAt: { $gte: monthStart } }),
      Script.countDocuments({ ...userFilter, createdAt: { $gte: monthStart } }),
      ViralScript.countDocuments({ ...userFilter, createdAt: { $gte: monthStart } }),
      UsageEvent.countDocuments({ category: 'image_gen', createdAt: { $gte: monthStart } }),
      DownloadedClip.countDocuments({ createdAt: { $gte: monthStart } })
    ])
    return {
      apifyCrawls: apifyCount,
      scriptGenerations: scriptCount,
      viralAnalyses: viralCount,
      thumbnailGenerations: thumbCount,
      clipDownloads: clipCount
    }
  } catch {
    return { ...DEFAULT_METRICS }
  }
}

/**
 * Returns the user's current plan, usage ledger for the active period,
 * and computed remaining allowances. Enforcement is controlled by ENFORCE_USAGE_LIMITS.
 */
const getUserEntitlements = async (userDoc) => {
  const subscription = userDoc?.subscription || {
    planId: 'free',
    status: 'active',
    billingProvider: 'none'
  }
  const plan = getPlanById(subscription.planId)
  const periodKey = getCurrentPeriodKey()

  let storedUsage = { ...DEFAULT_METRICS }
  if (userDoc?._id) {
    const record = await UsageRecord.findOne({ userId: userDoc._id, periodKey }).lean()
    if (record?.metrics) {
      storedUsage = { ...DEFAULT_METRICS, ...record.metrics }
    }
  }

  const liveUsage = await computeLiveCycleMetrics(userDoc?._id || null)
  const usage = {}
  for (const key of Object.keys(DEFAULT_METRICS)) {
    usage[key] = Math.max(Number(storedUsage[key] || 0), Number(liveUsage[key] || 0))
  }

  const remaining = {}
  for (const [metricKey, limit] of Object.entries(plan.limits)) {
    if (limit < 0) {
      remaining[metricKey] = -1
    } else {
      const used = Number(usage[metricKey] || 0)
      remaining[metricKey] = Math.max(0, limit - used)
    }
  }

  const enrichedUsage = {
    ...usage,
    socialCrawls: Number(usage.apifyCrawls || 0)
  }
  const enrichedLimits = {
    ...plan.limits,
    socialCrawls: plan.limits.apifyCrawls
  }
  const enrichedRemaining = {
    ...remaining,
    socialCrawls: remaining.apifyCrawls
  }

  return {
    enforcementEnabled: USAGE_LIMITS_ENFORCED,
    billingEnabled: false,
    periodKey,
    plan,
    availablePlans: typeof getAllPlans === 'function' ? getAllPlans() : [],
    subscription,
    usage: enrichedUsage,
    limits: enrichedLimits,
    remaining: enrichedRemaining
  }
}

/**
 * Express middleware hook for future per-endpoint quota enforcement.
 * Currently operates as a non-blocking pass-through while USAGE_LIMITS_ENFORCED is false.
 */
const checkUsageLimit = (metricKey) => async (req, res, next) => {
  if (!USAGE_LIMITS_ENFORCED) {
    return next()
  }

  try {
    const userId = req.session?.user?.id
    if (!userId) return res.status(401).json({ message: 'Unauthorized' })

    const planId = req.session?.user?.planId || 'free'
    const plan = getPlanById(planId)
    const limit = plan.limits[metricKey]

    if (limit === undefined || limit < 0) {
      return next()
    }

    const periodKey = getCurrentPeriodKey()
    const record = await UsageRecord.findOne({ userId, periodKey }).lean()
    const used = Number(record?.metrics?.[metricKey] || 0)

    if (used >= limit) {
      return res.status(402).json({
        message: `Monthly limit reached for ${metricKey}. Upgrade your plan to continue.`,
        code: 'USAGE_LIMIT_EXCEEDED',
        metricKey,
        used,
        limit,
        planId: plan.id
      })
    }

    return next()
  } catch (err) {
    return next(err)
  }
}

/**
 * Atomic usage counter increment for future metering calls.
 */
const recordUsage = async (userId, metricKey, amount = 1) => {
  if (!userId || !metricKey || !(metricKey in DEFAULT_METRICS)) return null
  const periodKey = getCurrentPeriodKey()
  return UsageRecord.findOneAndUpdate(
    { userId, periodKey },
    {
      $inc: { [`metrics.${metricKey}`]: amount },
      $set: { lastRecordedAt: new Date() }
    },
    { upsert: true, new: true }
  )
}

module.exports = {
  getCurrentPeriodKey,
  getUserEntitlements,
  checkUsageLimit,
  recordUsage
}
