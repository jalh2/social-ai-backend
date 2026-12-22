const UsageEvent = require('../models/usageEventModel')

const APIFY_BASE_URL = 'https://api.apify.com/v2'
const BILLING_CACHE_TTL_MS = 45 * 1000
const RUN_SYNC_THROTTLE_MS = 45 * 1000

const SERVICE_LABELS = {
  PAID_ACTORS_PER_EVENT: 'Pay-Per-Event Actors',
  PAID_ACTORS_PER_DATASET_ITEM: 'Pay-Per-Result Actors',
  PAID_ACTORS_FLAT_PRICE_PER_MONTH: 'Monthly Actor Rentals',
  ACTOR_COMPUTE_UNITS: 'Actor Compute Units (CU)',
  PROXY_RESIDENTIAL_TRANSFER_GBYTES: 'Residential Proxies (GB)',
  PROXY_SERPS: 'Google SERP Proxies',
  PROXY_UNBLOCKER_UNITS: 'Web Unblocker',
  DATA_TRANSFER_EXTERNAL_GBYTES: 'External Data Transfer',
  DATA_TRANSFER_INTERNAL_GBYTES: 'Internal Data Transfer'
}

const actorSlugCache = new Map()
let cachedBilling = { ts: 0, data: null }
let lastRunSyncTs = 0

const getTokenLazy = () => {
  try {
    const { getApifyToken } = require('../utils/apifyClient')
    return getApifyToken()
  } catch {
    return String(process.env.APIFY_API_TOKEN || '').trim()
  }
}

const mapActorToFeature = (actorSlug = '') => {
  const s = String(actorSlug || '').toLowerCase()
  if (s.includes('facebook')) return 'apify_facebook'
  if (s.includes('instagram')) return 'apify_instagram'
  if (s.includes('youtube')) return 'apify_youtube'
  if (s.includes('tiktok')) return 'apify_tiktok'
  if (s.includes('tweet') || s.includes('twitter') || s.includes('x-scraper')) return 'apify_x'
  return 'apify_crawl'
}

const resolveActorSlugs = async (token, actIds = []) => {
  const missing = [...new Set(actIds.filter(id => id && !actorSlugCache.has(id)))]
  if (missing.length > 0) {
    await Promise.allSettled(
      missing.map(async (actId) => {
        try {
          const res = await fetch(`${APIFY_BASE_URL}/acts/${encodeURIComponent(actId)}`, {
            headers: {
              Accept: 'application/json',
              Authorization: `Bearer ${token}`
            },
            signal: AbortSignal.timeout(5000)
          })
          if (!res.ok) return
          const body = await res.json()
          if (body?.data?.name) {
            const slug = body.data.username
              ? `${body.data.username}/${body.data.name}`
              : body.data.name
            actorSlugCache.set(actId, slug)
          }
        } catch {
          // keep raw actId fallback
        }
      })
    )
  }
  return actorSlugCache
}

const buildServiceBreakdown = (monthlyServiceUsage = {}) => {
  const rows = []
  let microInfraUsd = 0

  for (const [key, entry] of Object.entries(monthlyServiceUsage || {})) {
    const usd = Number(entry?.amountAfterVolumeDiscountUsd ?? entry?.baseAmountUsd ?? 0)
    if (usd <= 0) continue

    const directLabel = SERVICE_LABELS[key]
    if (directLabel && usd >= 0.002) {
      rows.push({
        key,
        label: directLabel,
        quantity: Number((Number(entry?.quantity) || 0).toFixed(4)),
        usd: Number(usd.toFixed(4))
      })
    } else {
      microInfraUsd += usd
    }
  }

  if (microInfraUsd > 0) {
    rows.push({
      key: 'STORAGE_AND_TRANSFER_MICRO',
      label: 'Storage, Queues & Data Reads',
      quantity: 0,
      usd: Number(microInfraUsd.toFixed(4))
    })
  }

  rows.sort((a, b) => b.usd - a.usd)
  return rows
}

const buildDailySpend = (dailyServiceUsages = []) => {
  if (!Array.isArray(dailyServiceUsages)) return []
  return dailyServiceUsages
    .map(day => ({
      date: day?.date || '',
      totalUsd: Number((Number(day?.totalUsageCreditsUsd) || 0).toFixed(4))
    }))
    .filter(d => d.date && d.totalUsd > 0)
}

/**
 * Queries Apify's official zero-cost billing endpoints:
 *  - GET /v2/users/me/limits
 *  - GET /v2/users/me/usage/monthly
 *  - GET /v2/users/me
 * Returns exact monthly usage USD, monthly hard limit USD, cycle dates, and itemized service breakdown.
 */
const fetchApifyAccountBilling = async ({ force = false } = {}) => {
  const token = getTokenLazy()
  if (!token) {
    return { configured: false }
  }

  if (!force && cachedBilling.data && Date.now() - cachedBilling.ts < BILLING_CACHE_TTL_MS) {
    return cachedBilling.data
  }

  const headers = {
    Accept: 'application/json',
    Authorization: `Bearer ${token}`
  }

  try {
    const [limitsRes, monthlyRes, meRes] = await Promise.all([
      fetch(`${APIFY_BASE_URL}/users/me/limits`, { headers, signal: AbortSignal.timeout(6500) }),
      fetch(`${APIFY_BASE_URL}/users/me/usage/monthly`, { headers, signal: AbortSignal.timeout(6500) }),
      fetch(`${APIFY_BASE_URL}/users/me`, { headers, signal: AbortSignal.timeout(6500) })
    ])

    if (!limitsRes.ok && !monthlyRes.ok) {
      return {
        configured: true,
        ok: false,
        error: `Apify billing lookup returned HTTP ${limitsRes.status}`
      }
    }

    const [limitsBody, monthlyBody, meBody] = await Promise.all([
      limitsRes.ok ? limitsRes.json().catch(() => null) : Promise.resolve(null),
      monthlyRes.ok ? monthlyRes.json().catch(() => null) : Promise.resolve(null),
      meRes.ok ? meRes.json().catch(() => null) : Promise.resolve(null)
    ])

    const limitsData = limitsBody?.data || {}
    const monthlyData = monthlyBody?.data || {}
    const meData = meBody?.data || {}

    const cycleStartAt =
      limitsData?.monthlyUsageCycle?.startAt ||
      monthlyData?.usageCycle?.startAt ||
      null
    const cycleEndAt =
      limitsData?.monthlyUsageCycle?.endAt ||
      monthlyData?.usageCycle?.endAt ||
      null

    const monthlyUsageUsd = Number(
      limitsData?.current?.monthlyUsageUsd ??
      monthlyData?.totalUsageCreditsUsdAfterVolumeDiscount ??
      0
    )
    const maxMonthlyUsageUsd = Number(
      limitsData?.limits?.maxMonthlyUsageUsd ??
      meData?.plan?.maxMonthlyUsageUsd ??
      meData?.plan?.monthlyUsageCreditsUsd ??
      5
    )
    const monthlyCreditsUsd = Number(
      meData?.plan?.monthlyUsageCreditsUsd ?? maxMonthlyUsageUsd
    )

    const remainingUsd = Math.max(0, maxMonthlyUsageUsd - monthlyUsageUsd)
    const overageUsd = Math.max(0, monthlyUsageUsd - maxMonthlyUsageUsd)
    const usagePercent = maxMonthlyUsageUsd > 0
      ? Number(((monthlyUsageUsd / maxMonthlyUsageUsd) * 100).toFixed(1))
      : 0

    let daysRemaining = null
    if (cycleEndAt) {
      const diffMs = new Date(cycleEndAt).getTime() - Date.now()
      daysRemaining = Math.max(0, Math.ceil(diffMs / (24 * 60 * 60 * 1000)))
    }

    const creditsExhausted = monthlyCreditsUsd > 0 && monthlyUsageUsd >= monthlyCreditsUsd

    const snapshot = {
      configured: true,
      ok: true,
      syncedAt: new Date().toISOString(),
      username: meData?.username || '',
      plan: {
        id: meData?.plan?.id || 'FREE',
        tier: meData?.plan?.tier || meData?.plan?.id || 'FREE',
        monthlyCreditsUsd: Number(monthlyCreditsUsd.toFixed(2))
      },
      cycle: {
        startAt: cycleStartAt,
        endAt: cycleEndAt,
        daysRemaining
      },
      monthlyUsageUsd: Number(monthlyUsageUsd.toFixed(4)),
      maxMonthlyUsageUsd: Number(maxMonthlyUsageUsd.toFixed(2)),
      remainingUsd: Number(remainingUsd.toFixed(4)),
      overageUsd: Number(overageUsd.toFixed(4)),
      creditsExhausted,
      creditsOverageUsd: Number(Math.max(0, monthlyUsageUsd - monthlyCreditsUsd).toFixed(4)),
      usagePercent,
      limitExceeded: maxMonthlyUsageUsd > 0 && monthlyUsageUsd >= maxMonthlyUsageUsd,
      nearLimit:
        (maxMonthlyUsageUsd > 0 && monthlyUsageUsd >= maxMonthlyUsageUsd * 0.75 && monthlyUsageUsd < maxMonthlyUsageUsd) ||
        (creditsExhausted && monthlyUsageUsd < maxMonthlyUsageUsd),
      serviceBreakdown: buildServiceBreakdown(monthlyData?.monthlyServiceUsage),
      dailySpend: buildDailySpend(monthlyData?.dailyServiceUsages)
    }

    cachedBilling = { ts: Date.now(), data: snapshot }
    return snapshot
  } catch (err) {
    return {
      configured: true,
      ok: false,
      error: err.message || 'Could not reach Apify billing endpoint'
    }
  }
}

/**
 * Syncs & reconciles recent Apify ActorRuns (`GET /v2/actor-runs?limit=200&desc=1`) into MongoDB `UsageEvent`.
 * Backfills historical runs (including TIMED-OUT, FAILED, and Render/Console runs) with exact `usageTotalUsd`,
 * and purges legacy un-linked guessed Apify estimates within the synced date window to prevent double-counting.
 */
const syncApifyRunsLedger = async ({ force = false, limit = 200 } = {}) => {
  const token = getTokenLazy()
  if (!token || !UsageEvent?.db || UsageEvent.db.readyState !== 1) {
    return { synced: 0 }
  }

  if (!force && Date.now() - lastRunSyncTs < RUN_SYNC_THROTTLE_MS) {
    return { synced: 0, throttled: true }
  }

  try {
    const safeLimit = Math.min(500, Math.max(20, Number(limit) || 200))
    const res = await fetch(`${APIFY_BASE_URL}/actor-runs?limit=${safeLimit}&desc=1`, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`
      },
      signal: AbortSignal.timeout(8000)
    })

    if (!res.ok) return { synced: 0 }
    const body = await res.json()
    const runs = Array.isArray(body?.data?.items) ? body.data.items : []
    lastRunSyncTs = Date.now()

    if (!runs.length) return { synced: 0 }

    const actIds = runs.map(r => r.actId).filter(Boolean)
    await resolveActorSlugs(token, actIds)

    const now = new Date()
    let oldestTimeMs = Infinity
    const bulkOps = []

    for (const run of runs) {
      if (!run?.id) continue
      const startedDate = run.startedAt ? new Date(run.startedAt) : now
      const startedMs = startedDate.getTime()
      if (Number.isFinite(startedMs) && startedMs < oldestTimeMs) {
        oldestTimeMs = startedMs
      }

      const actorSlug = actorSlugCache.get(run.actId) || run.actId || 'apify/actor'
      const feature = mapActorToFeature(actorSlug)
      const exactUsd = Number((Number(run.usageTotalUsd) || 0).toFixed(6))

      bulkOps.push({
        updateOne: {
          filter: { apifyRunId: run.id },
          update: {
            $set: {
              category: 'apify',
              feature,
              provider: 'apify',
              model: actorSlug,
              apifyRunId: run.id,
              runStatus: String(run.status || 'UNKNOWN'),
              estimatedCostUsd: exactUsd,
              actualCostUsd: exactUsd,
              isEstimate: false,
              updatedAt: now,
              'meta.actId': run.actId || '',
              'meta.finishedAt': run.finishedAt || null,
              'meta.origin': run.meta?.origin || 'API'
            },
            $setOnInsert: {
              createdAt: startedDate,
              inputTokens: 0,
              outputTokens: 0,
              imageCount: 0,
              itemCount: 0
            }
          },
          upsert: true
        }
      })
    }

    if (bulkOps.length > 0) {
      // Use raw collection bulkWrite so exact historical `createdAt: run.startedAt` is preserved
      await UsageEvent.collection.bulkWrite(bulkOps, { ordered: false })
    }

    // Remove legacy un-linked Apify estimate rows within the synced window / active cycle so they never double-count
    const cycleStartMs = cachedBilling.data?.cycle?.startAt
      ? new Date(cachedBilling.data.cycle.startAt).getTime()
      : Infinity
    const purgeFloorMs = Math.min(oldestTimeMs, cycleStartMs)
    if (Number.isFinite(purgeFloorMs)) {
      await UsageEvent.deleteMany({
        category: 'apify',
        $or: [
          { apifyRunId: { $exists: false } },
          { apifyRunId: null },
          { apifyRunId: '' }
        ],
        createdAt: { $gte: new Date(purgeFloorMs - 2 * 60 * 1000) }
      }).catch(() => {})
    }

    return { synced: bulkOps.length }
  } catch {
    return { synced: 0 }
  }
}

module.exports = {
  mapActorToFeature,
  fetchApifyAccountBilling,
  syncApifyRunsLedger
}
