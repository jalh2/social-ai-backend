const { fetchRssNews } = require('../adapters/rssNewsAdapter')
const { fetchYouTube } = require('../adapters/youtubeAdapter')
const { fetchXTwitter } = require('../adapters/xTwitterAdapter')
const { fetchMetaPlatform } = require('../adapters/metaCuratedAdapter')

const ADAPTER_TIMEOUT_MS = 14000

const withTimeout = (promise, ms, label) =>
  Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    )
  ])

const extractKeywords = (topic) =>
  String(topic || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 2 && !['the', 'and', 'for', 'with', 'about', 'from', 'that', 'this', 'what', 'on', 'in', 'to', 'of', 'a'].includes(w))

const scoreItem = (item, keywords) => {
  const titleLower = String(item.title || '').toLowerCase()
  const textLower = String(item.text || '').toLowerCase()

  let keywordScore = 0
  for (const kw of keywords) {
    if (titleLower.includes(kw)) keywordScore += 3
    else if (textLower.includes(kw)) keywordScore += 1.5
  }

  const ageHours = Math.max(1, (Date.now() - new Date(item.publishedAt).getTime()) / (1000 * 60 * 60))
  const recencyBonus = ageHours <= 24 ? 5 : ageHours <= 72 ? 3 : ageHours <= 168 ? 1.5 : 0.3

  const engagementTotal =
    (item.metrics?.views || 0) * 0.01 +
    (item.metrics?.likes || 0) * 2 +
    (item.metrics?.comments || 0) * 3 +
    (item.metrics?.reposts || 0) * 4
  const engagementBonus = Math.log10(engagementTotal + 10)

  const customBoost = item.matchedFrom === 'custom_handle' ? 3.5 : item.matchedFrom === 'curated' ? 1.5 : 0
  const weight = Number(item.sourceWeight) || 1

  return Number(((keywordScore + recencyBonus + engagementBonus + customBoost) * weight).toFixed(2))
}

const runAdapter = async (platform, fn) => {
  const started = Date.now()
  try {
    const result = await withTimeout(fn(), ADAPTER_TIMEOUT_MS, platform)
    return {
      items: Array.isArray(result.items) ? result.items : [],
      status: {
        platform,
        ok: Boolean(result.ok),
        count: Array.isArray(result.items) ? result.items.length : 0,
        durationMs: Date.now() - started,
        error: result.error || '',
        note: result.note || ''
      }
    }
  } catch (err) {
    return {
      items: [],
      status: {
        platform,
        ok: false,
        count: 0,
        durationMs: Date.now() - started,
        error: err.message || 'Adapter failed',
        note: ''
      }
    }
  }
}

const gatherStoryData = async ({
  topic,
  sources = [],
  customHandles = [],
  platforms = ['news', 'youtube', 'x', 'instagram', 'facebook'],
  timeWindowHours = 168
}) => {
  const requested = new Set(platforms.map(p => String(p).toLowerCase()))
  const tasks = []

  if (requested.has('news')) {
    tasks.push(runAdapter('news', () => fetchRssNews({ topic, sources })))
  }
  if (requested.has('youtube')) {
    tasks.push(runAdapter('youtube', () => fetchYouTube({ topic, sources, customHandles })))
  }
  if (requested.has('x')) {
    tasks.push(runAdapter('x', () => fetchXTwitter({ topic, sources, customHandles })))
  }
  if (requested.has('instagram')) {
    tasks.push(runAdapter('instagram', () => fetchMetaPlatform({ platform: 'instagram', topic, sources, customHandles })))
  }
  if (requested.has('facebook')) {
    tasks.push(runAdapter('facebook', () => fetchMetaPlatform({ platform: 'facebook', topic, sources, customHandles })))
  }

  const results = await Promise.all(tasks)
  const adapterStatus = results.map(r => r.status)
  const allRaw = results.flatMap(r => r.items)

  // Deduplicate by uid and canonical URL
  const seenUids = new Set()
  const seenUrls = new Set()
  const deduped = []

  for (const item of allRaw) {
    const cleanUrl = String(item.url || '').split('?')[0].toLowerCase()
    if (seenUids.has(item.uid)) continue
    if (cleanUrl && seenUrls.has(cleanUrl)) continue
    seenUids.add(item.uid)
    if (cleanUrl) seenUrls.add(cleanUrl)
    deduped.push(item)
  }

  // Apply time window filter (fall back to unfiltered if window leaves too few items)
  let filtered = deduped
  if (Number(timeWindowHours) > 0) {
    const cutoff = Date.now() - Number(timeWindowHours) * 60 * 60 * 1000
    const recent = deduped.filter(item => new Date(item.publishedAt).getTime() >= cutoff)
    if (recent.length >= 3) {
      filtered = recent
    }
  }

  const keywords = extractKeywords(topic)
  const scored = filtered.map(item => ({
    ...item,
    relevanceScore: scoreItem(item, keywords)
  }))

  scored.sort((a, b) => b.relevanceScore - a.relevanceScore)

  return {
    items: scored,
    adapterStatus
  }
}

module.exports = { gatherStoryData }
