const UsageEvent = require('../models/usageEventModel')

const FEATURE_LABELS = {
  niche_discovery: 'AI Niche Discovery',
  long_form_script: 'Long-Form / Beat Scripts',
  viral_script: 'Short-Form Viral Scripts',
  source_analysis: 'Source Viral vs. Flop AI',
  thumbnail_hooks: 'Thumbnail Hook Ideas',
  thumbnail_style_vision: 'Thumbnail Style Vision',
  thumbnail_image_gen: 'Thumbnail AI Image Gen',
  thumbnail_ai_teardrop: 'Thumbnail AI Teardrop',
  thumbnail_ai_enhance_4k: 'Thumbnail AI 4K Enhance',
  thumbnail_ai_face_effect: 'Thumbnail AI Face Effects',
  apify_facebook: 'Apify · Facebook Scraper',
  apify_instagram: 'Apify · Instagram Scraper',
  apify_youtube: 'Apify · YouTube Scraper',
  apify_tiktok: 'Apify · TikTok Scraper',
  apify_x: 'Apify · X / Twitter Scraper',
  apify_crawl: 'Apify · Other Social Actors',
  apify_infra: 'Apify · Storage, Transfer & Unsynced Fees',
  other_llm: 'Other AI Calls'
}

// Official USD per 1M tokens
const LLM_RATES_PER_1M = [
  { match: /gemini-2\.5-pro/i, input: 1.25, output: 10.0 },
  { match: /gemini-2\.5-flash-lite|gemini-2\.0-flash-lite|flash-lite/i, input: 0.10, output: 0.40 },
  { match: /gemini-2\.5-flash|gemini-2\.0-flash|gemini/i, input: 0.30, output: 2.50 },
  { match: /gpt-4o-mini/i, input: 0.15, output: 0.60 },
  { match: /gpt-4o|gpt-4\.1/i, input: 2.50, output: 10.0 }
]

const IMAGE_RATE_USD = 0.039

// Fallback Apify rates ONLY when an offline test lacks an ActorRun usageTotalUsd
const APIFY_ESTIMATE_RATES = [
  { match: /facebook/i, base: 0.005, perItem: 0.0050 },
  { match: /instagram/i, base: 0.004, perItem: 0.0027 },
  { match: /tiktok/i, base: 0.004, perItem: 0.0035 },
  { match: /youtube/i, base: 0.005, perItem: 0.0040 },
  { match: /tweet|twitter|x-scraper/i, base: 0.003, perItem: 0.0005 }
]

const mapActorToFeature = (actorId = '') => {
  const s = String(actorId || '').toLowerCase()
  if (s.includes('facebook')) return 'apify_facebook'
  if (s.includes('instagram')) return 'apify_instagram'
  if (s.includes('youtube')) return 'apify_youtube'
  if (s.includes('tiktok')) return 'apify_tiktok'
  if (s.includes('tweet') || s.includes('twitter') || s.includes('x-scraper')) return 'apify_x'
  return 'apify_crawl'
}

const mapSchemaToFeature = (schemaName = '') => {
  const s = String(schemaName || '').toLowerCase()
  if (s.includes('niche_source_discovery')) return 'niche_discovery'
  if (s.includes('editorial_research') || s.includes('beat')) return 'long_form_script'
  if (s.includes('viral')) return 'viral_script'
  if (s.includes('source_viral_vs_flop') || s.includes('performance')) return 'source_analysis'
  if (s.includes('hook')) return 'thumbnail_hooks'
  return 'other_llm'
}

const estimateLlmCostUsd = (model = '', inputTokens = 0, outputTokens = 0) => {
  const rate = LLM_RATES_PER_1M.find(r => r.match.test(String(model || ''))) || { input: 0.30, output: 2.50 }
  const cost = (Math.max(0, inputTokens) / 1_000_000) * rate.input +
    (Math.max(0, outputTokens) / 1_000_000) * rate.output
  return Number(cost.toFixed(6))
}

const estimateApifyCostUsd = (actorId = '', itemCount = 0) => {
  const rate = APIFY_ESTIMATE_RATES.find(r => r.match.test(String(actorId || ''))) || { base: 0.005, perItem: 0.003 }
  const cost = rate.base + Math.max(0, Number(itemCount) || 0) * rate.perItem
  return Number(cost.toFixed(6))
}

const safeRecord = (payload) => {
  try {
    if (!UsageEvent?.db || UsageEvent.db.readyState !== 1) return
    UsageEvent.create(payload).catch(() => {})
  } catch {
    // Non-blocking: never interrupt AI or Apify operations
  }
}

const recordLlmUsage = ({
  provider = 'gemini',
  model = '',
  schemaName = '',
  feature = '',
  category = 'llm',
  inputTokens = 0,
  outputTokens = 0,
  isEstimate = false,
  meta = {}
}) => {
  const resolvedFeature = feature || mapSchemaToFeature(schemaName)
  const inTok = Math.max(0, Math.round(Number(inputTokens) || 0))
  const outTok = Math.max(0, Math.round(Number(outputTokens) || 0))
  const costUsd = estimateLlmCostUsd(model, inTok, outTok)

  safeRecord({
    category,
    feature: resolvedFeature,
    provider,
    model,
    inputTokens: inTok,
    outputTokens: outTok,
    estimatedCostUsd: costUsd,
    actualCostUsd: isEstimate ? null : costUsd,
    isEstimate,
    meta
  })
}

const recordImageUsage = ({
  provider = 'gemini',
  model = 'gemini-3.1-flash-image',
  feature = 'thumbnail_image_gen',
  imageCount = 1,
  inputTokens = 0,
  outputTokens = 0,
  meta = {}
}) => {
  const count = Math.max(1, Math.round(Number(imageCount) || 1))
  const tokenCost = estimateLlmCostUsd(model, inputTokens, outputTokens)
  const estimatedCostUsd = Number((count * IMAGE_RATE_USD + tokenCost).toFixed(6))

  safeRecord({
    category: 'image_gen',
    feature,
    provider,
    model,
    inputTokens: Math.max(0, Math.round(Number(inputTokens) || 0)),
    outputTokens: Math.max(0, Math.round(Number(outputTokens) || 0)),
    imageCount: count,
    estimatedCostUsd,
    actualCostUsd: null,
    isEstimate: true,
    meta
  })
}

/**
 * Upserts an exact Apify ActorRun record by `apifyRunId` using Apify's billed `usageTotalUsd`.
 */
const upsertApifyRunUsage = ({
  apifyRunId = '',
  actorId = '',
  runStatus = 'SUCCEEDED',
  usageTotalUsd = null,
  itemCount = 0,
  startedAt = null,
  chargedEventCounts = null,
  meta = {}
}) => {
  try {
    if (!UsageEvent?.db || UsageEvent.db.readyState !== 1) return

    const billedEvents =
      Number(chargedEventCounts?.post) ||
      Number(chargedEventCounts?.result) ||
      Number(chargedEventCounts?.item) ||
      0
    const count = Math.max(0, Math.round(Number(itemCount) || billedEvents || 0))
    const hasExactUsd = typeof usageTotalUsd === 'number' && Number.isFinite(usageTotalUsd)
    const costUsd = hasExactUsd
      ? Number(usageTotalUsd.toFixed(6))
      : estimateApifyCostUsd(actorId, count)
    const feature = mapActorToFeature(actorId)

    if (!apifyRunId) {
      safeRecord({
        category: 'apify',
        feature,
        provider: 'apify',
        model: actorId,
        runStatus: String(runStatus || ''),
        itemCount: count,
        estimatedCostUsd: costUsd,
        actualCostUsd: hasExactUsd ? costUsd : null,
        isEstimate: !hasExactUsd,
        meta: { ...meta, ...(chargedEventCounts ? { chargedEventCounts } : {}) }
      })
      return
    }

    const startedDate = startedAt ? new Date(startedAt) : new Date()
    const now = new Date()

    const $set = {
      category: 'apify',
      feature,
      provider: 'apify',
      apifyRunId,
      runStatus: String(runStatus || 'SUCCEEDED'),
      estimatedCostUsd: costUsd,
      actualCostUsd: hasExactUsd ? costUsd : null,
      isEstimate: !hasExactUsd,
      updatedAt: now
    }
    if (actorId) $set.model = actorId
    if (count > 0) $set.itemCount = count
    if (chargedEventCounts) $set['meta.chargedEventCounts'] = chargedEventCounts

    UsageEvent.collection.updateOne(
      { apifyRunId },
      {
        $set,
        $setOnInsert: {
          createdAt: startedDate,
          inputTokens: 0,
          outputTokens: 0,
          imageCount: 0,
          ...(count === 0 ? { itemCount: 0 } : {})
        }
      },
      { upsert: true }
    ).catch(() => {})
  } catch {
    // Non-blocking
  }
}

const recordApifyUsage = ({ actorId = '', itemCount = 0, apifyRunId = '', usageTotalUsd = null, runStatus = '', meta = {} }) => {
  upsertApifyRunUsage({
    apifyRunId,
    actorId,
    runStatus,
    usageTotalUsd,
    itemCount,
    meta
  })
}

const getStartOfCurrentUtcMonth = () => {
  const now = new Date()
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0))
}

const getUsageSummary = async ({ days = 'cycle', forceRefresh = false } = {}) => {
  const {
    fetchApifyAccountBilling,
    syncApifyRunsLedger
  } = require('./apifyUsageSyncService')

  // Sync live Apify billing limits first so run-ledger cleanup knows the exact billing cycle start
  const apifyBilling = await fetchApifyAccountBilling({ force: forceRefresh })
  await syncApifyRunsLedger({ force: forceRefresh })

  const rawMode = String(days ?? 'cycle').trim().toLowerCase()
  const isAll = rawMode === 'all'
  const isCycle = rawMode === 'cycle' || rawMode === 'billing'

  let windowMode = 'days'
  let numericDays = null
  let windowStartDate = null

  if (isAll) {
    windowMode = 'all'
  } else if (isCycle) {
    windowMode = 'cycle'
    windowStartDate = apifyBilling?.cycle?.startAt
      ? new Date(apifyBilling.cycle.startAt)
      : getStartOfCurrentUtcMonth()
  } else {
    numericDays = Math.min(365, Math.max(1, Number(days) || 30))
    windowStartDate = new Date(Date.now() - numericDays * 24 * 60 * 60 * 1000)
  }

  const match = windowStartDate ? { createdAt: { $gte: windowStartDate } } : {}

  const [featureRows, providerRows, apifyStatusRows, recentEvents] = await Promise.all([
    UsageEvent.aggregate([
      { $match: match },
      {
        $group: {
          _id: '$feature',
          category: { $first: '$category' },
          calls: { $sum: 1 },
          timedOutCalls: {
            $sum: {
              $cond: [{ $in: ['$runStatus', ['TIMED-OUT', 'TIMING-OUT']] }, 1, 0]
            }
          },
          failedCalls: {
            $sum: {
              $cond: [{ $in: ['$runStatus', ['FAILED', 'ABORTED']] }, 1, 0]
            }
          },
          exactCalls: {
            $sum: { $cond: [{ $eq: ['$isEstimate', false] }, 1, 0] }
          },
          inputTokens: { $sum: '$inputTokens' },
          outputTokens: { $sum: '$outputTokens' },
          imageCount: { $sum: '$imageCount' },
          itemCount: { $sum: '$itemCount' },
          estimatedUsd: { $sum: '$estimatedCostUsd' }
        }
      },
      { $sort: { estimatedUsd: -1, calls: -1 } }
    ]),
    UsageEvent.aggregate([
      { $match: match },
      {
        $group: {
          _id: '$provider',
          calls: { $sum: 1 },
          estimatedUsd: { $sum: '$estimatedCostUsd' }
        }
      },
      { $sort: { estimatedUsd: -1 } }
    ]),
    UsageEvent.aggregate([
      { $match: { ...match, category: 'apify' } },
      {
        $group: {
          _id: '$runStatus',
          runs: { $sum: 1 },
          usd: { $sum: '$estimatedCostUsd' }
        }
      }
    ]),
    UsageEvent.find(match)
      .sort({ createdAt: -1 })
      .limit(10)
      .lean()
  ])

  let totalEstimatedUsd = 0
  let exactSpendUsd = 0
  let estimatedOnlyUsd = 0
  let totalCalls = 0
  let totalInputTokens = 0
  let totalOutputTokens = 0
  let totalImages = 0
  let totalApifyRuns = 0
  let totalApifyItems = 0
  let apifyRunsSumUsd = 0

  const byFeature = featureRows.map(row => {
    const rawUsd = row.estimatedUsd || 0
    const usd = Number(rawUsd.toFixed(4))
    const isApify = row.category === 'apify' || String(row._id || '').startsWith('apify_')
    const isExactFeature = row.exactCalls === row.calls && row.calls > 0

    totalEstimatedUsd += rawUsd
    if (isExactFeature) exactSpendUsd += rawUsd
    else estimatedOnlyUsd += rawUsd

    totalCalls += row.calls || 0
    totalInputTokens += row.inputTokens || 0
    totalOutputTokens += row.outputTokens || 0
    totalImages += row.imageCount || 0

    if (isApify) {
      totalApifyRuns += row.calls || 0
      totalApifyItems += row.itemCount || 0
      apifyRunsSumUsd += rawUsd
    }

    return {
      feature: row._id,
      label: FEATURE_LABELS[row._id] || row._id,
      category: isApify ? 'apify' : (row.category || 'llm'),
      calls: row.calls || 0,
      timedOutCalls: row.timedOutCalls || 0,
      failedCalls: row.failedCalls || 0,
      isExact: isExactFeature,
      inputTokens: row.inputTokens || 0,
      outputTokens: row.outputTokens || 0,
      imageCount: row.imageCount || 0,
      itemCount: row.itemCount || 0,
      estimatedUsd: usd
    }
  })

  // Reconcile Apify cycle billing delta (e.g. storage/transfer fees or runs older than 200-run window)
  let apifyInfraDeltaUsd = 0
  if (
    windowMode === 'cycle' &&
    apifyBilling?.ok &&
    typeof apifyBilling.monthlyUsageUsd === 'number' &&
    apifyBilling.monthlyUsageUsd > apifyRunsSumUsd + 0.002
  ) {
    apifyInfraDeltaUsd = Number((apifyBilling.monthlyUsageUsd - apifyRunsSumUsd).toFixed(4))
    totalEstimatedUsd += apifyInfraDeltaUsd
    exactSpendUsd += apifyInfraDeltaUsd
    byFeature.push({
      feature: 'apify_infra',
      label: FEATURE_LABELS.apify_infra,
      category: 'apify',
      calls: 0,
      timedOutCalls: 0,
      failedCalls: 0,
      isExact: true,
      inputTokens: 0,
      outputTokens: 0,
      imageCount: 0,
      itemCount: 0,
      estimatedUsd: apifyInfraDeltaUsd
    })
    byFeature.sort((a, b) => b.estimatedUsd - a.estimatedUsd)
  }

  const byProvider = providerRows.map(row => {
    const baseUsd = row.estimatedUsd || 0
    const adjustedUsd = row._id === 'apify' ? baseUsd + apifyInfraDeltaUsd : baseUsd
    return {
      provider: row._id,
      calls: row.calls || 0,
      estimatedUsd: Number(adjustedUsd.toFixed(4))
    }
  })
  if (apifyInfraDeltaUsd > 0 && !byProvider.some(p => p.provider === 'apify')) {
    byProvider.push({
      provider: 'apify',
      calls: 0,
      estimatedUsd: Number(apifyInfraDeltaUsd.toFixed(4))
    })
  }
  byProvider.sort((a, b) => b.estimatedUsd - a.estimatedUsd)

  const apifyRunHealth = {
    succeededRuns: 0,
    succeededUsd: 0,
    timedOutRuns: 0,
    timedOutUsd: 0,
    failedRuns: 0,
    failedUsd: 0
  }
  for (const st of apifyStatusRows) {
    const status = String(st._id || '').toUpperCase()
    if (status === 'SUCCEEDED') {
      apifyRunHealth.succeededRuns += st.runs || 0
      apifyRunHealth.succeededUsd += st.usd || 0
    } else if (status === 'TIMED-OUT' || status === 'TIMING-OUT') {
      apifyRunHealth.timedOutRuns += st.runs || 0
      apifyRunHealth.timedOutUsd += st.usd || 0
    } else if (status === 'FAILED' || status === 'ABORTED') {
      apifyRunHealth.failedRuns += st.runs || 0
      apifyRunHealth.failedUsd += st.usd || 0
    }
  }
  apifyRunHealth.succeededUsd = Number(apifyRunHealth.succeededUsd.toFixed(4))
  apifyRunHealth.timedOutUsd = Number(apifyRunHealth.timedOutUsd.toFixed(4))
  apifyRunHealth.failedUsd = Number(apifyRunHealth.failedUsd.toFixed(4))

  return {
    windowMode,
    windowDays: isAll ? 'all' : (isCycle ? 'cycle' : numericDays),
    windowStartAt: windowStartDate ? windowStartDate.toISOString() : null,
    totalEstimatedUsd: Number(totalEstimatedUsd.toFixed(4)),
    exactSpendUsd: Number(exactSpendUsd.toFixed(4)),
    estimatedOnlyUsd: Number(estimatedOnlyUsd.toFixed(4)),
    totalCalls,
    totalInputTokens,
    totalOutputTokens,
    totalImages,
    totalApifyRuns,
    totalApifyItems,
    apifyBilling: apifyBilling?.configured ? apifyBilling : null,
    apifyRunHealth,
    byFeature,
    byProvider,
    recentEvents: recentEvents.map(ev => ({
      _id: ev._id,
      feature: ev.feature,
      label: FEATURE_LABELS[ev.feature] || ev.feature,
      provider: ev.provider,
      model: ev.model,
      runStatus: ev.runStatus || '',
      estimatedCostUsd: Number((ev.estimatedCostUsd || 0).toFixed(4)),
      isEstimate: Boolean(ev.isEstimate),
      createdAt: ev.createdAt
    })),
    pricingNote: apifyBilling?.ok
      ? 'Apify spend is synced directly from Apify’s official Billing & ActorRuns APIs (exact USD including timed-out runs and storage/transfer). LLM calls use exact Gemini/OpenAI token counts; AI image ops are estimated at ~$0.039/image.'
      : 'LLM calls use exact Gemini/OpenAI token counts; AI image ops are estimated at ~$0.039/image.'
  }
}

module.exports = {
  FEATURE_LABELS,
  mapActorToFeature,
  recordLlmUsage,
  recordImageUsage,
  upsertApifyRunUsage,
  recordApifyUsage,
  getUsageSummary
}
