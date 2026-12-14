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
  apify_crawl: 'Apify Social Crawls (Est.)',
  other_llm: 'Other AI Calls'
}

// Rough USD per 1M tokens
const LLM_RATES_PER_1M = [
  { match: /gemini-2\.5-pro/i, input: 1.25, output: 10.0 },
  { match: /gemini-2\.5-flash|gemini-2\.0-flash|gemini/i, input: 0.30, output: 2.50 },
  { match: /gpt-4o-mini/i, input: 0.15, output: 0.60 },
  { match: /gpt-4o|gpt-4\.1/i, input: 2.50, output: 10.0 }
]

// Rough USD per generated image
const IMAGE_RATE_USD = 0.039

// Rough Apify estimate: base run cost + per-item estimate
const APIFY_ESTIMATE_RATES = [
  { match: /instagram/i, base: 0.004, perItem: 0.0023 },
  { match: /tiktok/i, base: 0.004, perItem: 0.0030 },
  { match: /tweet|twitter|x-scraper/i, base: 0.003, perItem: 0.0004 },
  { match: /youtube/i, base: 0.005, perItem: 0.0025 },
  { match: /facebook/i, base: 0.005, perItem: 0.0030 }
]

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
  const rate = APIFY_ESTIMATE_RATES.find(r => r.match.test(String(actorId || ''))) || { base: 0.004, perItem: 0.0025 }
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
  const estimatedCostUsd = estimateLlmCostUsd(model, inTok, outTok)

  safeRecord({
    category,
    feature: resolvedFeature,
    provider,
    model,
    inputTokens: inTok,
    outputTokens: outTok,
    estimatedCostUsd,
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
    isEstimate: true,
    meta
  })
}

const recordApifyUsage = ({ actorId = '', itemCount = 0, meta = {} }) => {
  const count = Math.max(0, Math.round(Number(itemCount) || 0))
  const estimatedCostUsd = estimateApifyCostUsd(actorId, count)

  safeRecord({
    category: 'apify',
    feature: 'apify_crawl',
    provider: 'apify',
    model: actorId,
    itemCount: count,
    estimatedCostUsd,
    isEstimate: true,
    meta
  })
}

const getUsageSummary = async ({ days = 30 } = {}) => {
  const isAll = String(days).toLowerCase() === 'all'
  const numericDays = isAll ? null : Math.min(365, Math.max(1, Number(days) || 30))
  const match = numericDays
    ? { createdAt: { $gte: new Date(Date.now() - numericDays * 24 * 60 * 60 * 1000) } }
    : {}

  const [featureRows, providerRows, recentEvents] = await Promise.all([
    UsageEvent.aggregate([
      { $match: match },
      {
        $group: {
          _id: '$feature',
          category: { $first: '$category' },
          calls: { $sum: 1 },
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
    UsageEvent.find(match)
      .sort({ createdAt: -1 })
      .limit(8)
      .lean()
  ])

  let totalEstimatedUsd = 0
  let totalCalls = 0
  let totalInputTokens = 0
  let totalOutputTokens = 0
  let totalImages = 0
  let totalApifyRuns = 0
  let totalApifyItems = 0

  const byFeature = featureRows.map(row => {
    const usd = Number((row.estimatedUsd || 0).toFixed(4))
    totalEstimatedUsd += row.estimatedUsd || 0
    totalCalls += row.calls || 0
    totalInputTokens += row.inputTokens || 0
    totalOutputTokens += row.outputTokens || 0
    totalImages += row.imageCount || 0
    if (row._id === 'apify_crawl') {
      totalApifyRuns += row.calls || 0
      totalApifyItems += row.itemCount || 0
    }
    return {
      feature: row._id,
      label: FEATURE_LABELS[row._id] || row._id,
      category: row.category || 'llm',
      calls: row.calls || 0,
      inputTokens: row.inputTokens || 0,
      outputTokens: row.outputTokens || 0,
      imageCount: row.imageCount || 0,
      itemCount: row.itemCount || 0,
      estimatedUsd: usd
    }
  })

  const byProvider = providerRows.map(row => ({
    provider: row._id,
    calls: row.calls || 0,
    estimatedUsd: Number((row.estimatedUsd || 0).toFixed(4))
  }))

  return {
    windowDays: isAll ? 'all' : numericDays,
    totalEstimatedUsd: Number(totalEstimatedUsd.toFixed(4)),
    totalCalls,
    totalInputTokens,
    totalOutputTokens,
    totalImages,
    totalApifyRuns,
    totalApifyItems,
    byFeature,
    byProvider,
    recentEvents: recentEvents.map(ev => ({
      _id: ev._id,
      feature: ev.feature,
      label: FEATURE_LABELS[ev.feature] || ev.feature,
      provider: ev.provider,
      model: ev.model,
      estimatedCostUsd: Number((ev.estimatedCostUsd || 0).toFixed(4)),
      isEstimate: Boolean(ev.isEstimate),
      createdAt: ev.createdAt
    })),
    pricingNote: 'Rough USD estimate using Gemini/OpenAI token rates, ~$0.039/image for AI thumbnails, teardrops & 4K enhancements, and estimated per-run/per-item Apify rates.'
  }
}

module.exports = {
  FEATURE_LABELS,
  recordLlmUsage,
  recordImageUsage,
  recordApifyUsage,
  getUsageSummary
}
