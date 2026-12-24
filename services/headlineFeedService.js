const Parser = require('rss-parser')
const crypto = require('crypto')
const NicheProfile = require('../models/nicheProfileModel')
const TrackedSource = require('../models/trackedSourceModel')
const SourceFeedSnapshot = require('../models/sourceFeedSnapshotModel')
const TrendingFeedCache = require('../models/trendingFeedCacheModel')
const { fetchYouTubeViaYtSearch } = require('../adapters/apifyYoutubeAdapter')
const { fetchX } = require('../adapters/apifyXAdapter')
const { fetchTikTok } = require('../adapters/apifyTikTokAdapter')
const { fetchInstagram } = require('../adapters/apifyInstagramAdapter')
const { fetchFacebook } = require('../adapters/apifyFacebookAdapter')
const { isApifyConfigured } = require('../utils/apifyClient')
const { fetchApifyAccountBilling } = require('./apifyUsageSyncService')
const { stripHtml, safeDate } = require('../utils/normalizeItem')
const { scoreConflict } = require('../utils/conflictScorer')

const parser = new Parser({
  timeout: 7000,
  headers: {
    'User-Agent': 'Mozilla/5.0 (compatible; SocialAI-ResearchDesk/2.0)'
  }
})

const NEWS_CACHE_TTL_MS = 15 * 60 * 1000
const SOCIAL_CACHE_TTL_MS = 45 * 60 * 1000
const SOCIAL_ADAPTER_TIMEOUT_MS = 38000
const SOCIAL_PLATFORMS = ['youtube', 'x', 'tiktok', 'instagram', 'facebook']
const SAVED_BUCKET = 'saved'

const newsCacheByKey = new Map()
const socialCacheByKey = new Map()
const inflightNewsByKey = new Map()
const inflightSocialByKey = new Map()
let ttlIndexDropAttempted = false

const ensureNoTtlIndex = () => {
  if (ttlIndexDropAttempted) return
  if (!TrendingFeedCache?.db || TrendingFeedCache.db.readyState !== 1) return
  ttlIndexDropAttempted = true
  TrendingFeedCache.collection.dropIndex('expiresAt_1').catch(() => {})
}

const withTimeout = (promise, ms, label) =>
  Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    )
  ])

const cleanSuggestedTopic = (rawTitle = '') => {
  const stripped = stripHtml(rawTitle)
    .replace(/\s+[-|–—]\s+[^-|–—]{2,40}$/, '')
    .trim()
  return stripped.length >= 10 ? stripped : stripHtml(rawTitle)
}

const cleanSocialSuggestedTopic = (title = '', text = '') => {
  const base = String(title || text || '')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/(^|\s)#[\w-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!base) return stripHtml(title || text || '').slice(0, 110)
  if (base.length <= 110) return base
  const clipped = base.slice(0, 110)
  const lastSpace = clipped.lastIndexOf(' ')
  return (lastSpace > 60 ? clipped.slice(0, lastSpace) : clipped).trim()
}

const makeId = (str) =>
  crypto.createHash('sha1').update(String(str || Date.now())).digest('hex').slice(0, 14)

const normalizeTitleKey = (title = '') =>
  String(title)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .split(/\s+/)
    .slice(0, 7)
    .join(' ')

const normalizeTimeWindowHours = (raw) => {
  if (raw === 0 || raw === '0') return 0
  if (raw === undefined || raw === null || raw === '') return 168
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) return 168
  return Math.round(parsed)
}

const mapHoursToGoogleWhen = (hours) => {
  if (!hours || hours <= 0) return ''
  if (hours <= 24) return 'when:1d'
  if (hours <= 72) return 'when:3d'
  if (hours <= 168) return 'when:7d'
  if (hours <= 720) return 'when:30d'
  return `when:${Math.min(365, Math.ceil(hours / 24))}d`
}

const buildSocialNicheQuery = (niche) => {
  const keywords = Array.isArray(niche?.keywords)
    ? niche.keywords.map(k => String(k || '').trim()).filter(Boolean)
    : []
  if (keywords.length >= 2 && keywords[0].length <= 5) {
    return `${keywords[0]} ${keywords[1]}`.slice(0, 60)
  }
  if (keywords.length >= 1) {
    return keywords[0].slice(0, 60)
  }
  return String(niche?.name || '')
    .replace(/&/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
}

const fetchDirectRss = async (source) => {
  const feed = await parser.parseURL(source.handles.rssUrl)
  return (feed.items || []).slice(0, 10).map(item => {
    const title = stripHtml(item.title || '')
    return {
      id: makeId(item.guid || item.link || title),
      title,
      suggestedTopic: cleanSuggestedTopic(title),
      snippet: stripHtml(item.contentSnippet || item.content || '').slice(0, 220),
      sourceId: source._id ? String(source._id) : '',
      sourceName: source.name,
      authorHandle: '',
      category: source.category,
      platform: 'news',
      sourceType: 'news',
      url: item.link || '',
      thumbnailUrl: item.enclosure?.url || '',
      publishedAt: safeDate(item.pubDate || item.isoDate),
      mediaType: 'article',
      metrics: { views: 0, likes: 0, comments: 0, reposts: 0 },
      outlierRatio: 0
    }
  })
}

const PURE_HIPHOP_DOMAINS = new Set([
  'xxlmag.com',
  'hiphopdx.com',
  'hotnewhiphop.com',
  'thesource.com',
  'rap-up.com',
  'allhiphop.com',
  '2dopeboyz.com',
  'vladtv.com',
  'worldstarhiphop.com',
  'theshaderoom.com',
  'ourgenerationmusic.com',
  'kollegekidd.com',
  'hot97.com',
  'revolt.tv',
  'vibe.com'
])

const CONFLICT_QUERY_TERMS = '(beef OR diss OR feud OR slams OR lawsuit OR arrested OR backlash OR controversy)'
const COMPACT_TREND_TERMS = '(trend OR study OR launch OR advice OR viral OR new)'

const invalidateHeadlineCache = (nicheId, { purgeSaved = false } = {}) => {
  if (!nicheId) return
  const prefix = `${String(nicheId)}:`
  for (const key of newsCacheByKey.keys()) {
    if (key.startsWith(prefix)) newsCacheByKey.delete(key)
  }
  for (const key of socialCacheByKey.keys()) {
    if (key.startsWith(prefix)) socialCacheByKey.delete(key)
  }
  if (purgeSaved && TrendingFeedCache?.db?.readyState === 1) {
    TrendingFeedCache.deleteMany({ nicheId }).catch(() => {})
  }
}

const doesCachedItemMatchSource = (item, source) => {
  if (!item || !source) return false
  if (item.sourceId && source._id && String(item.sourceId) === String(source._id)) return true
  const srcName = String(source.name || '').trim().toLowerCase()
  const itemSrcName = String(item.sourceName || '').trim().toLowerCase()
  if (srcName && itemSrcName && srcName === itemSrcName) return true
  const itemHandle = String(item.authorHandle || '').replace(/^@+/, '').trim().toLowerCase()
  if (itemHandle && source.handles) {
    for (const key of ['youtube', 'x', 'tiktok', 'instagram', 'facebook']) {
      const h = String(source.handles[key] || '').replace(/^@+/, '').trim().toLowerCase()
      if (h && h === itemHandle) return true
    }
  }
  return false
}

const removeSourceFromHeadlineCache = async (nicheId, source) => {
  if (!nicheId) return
  invalidateHeadlineCache(nicheId, { purgeSaved: false })
  if (!source || !TrendingFeedCache?.db || TrendingFeedCache.db.readyState !== 1) return
  try {
    const docs = await TrendingFeedCache.find({ nicheId })
    for (const doc of docs) {
      const before = Array.isArray(doc.items) ? doc.items : []
      const filtered = before.filter(item => !doesCachedItemMatchSource(item, source))
      if (filtered.length !== before.length) {
        doc.items = filtered
        await doc.save()
      }
    }
  } catch {
    // Non-blocking cache prune
  }
}

/**
 * Formats a compact Google News boolean OR group capped at `maxTerms` short phrases
 * so queries never exceed Google News RSS's ~30-word silent drop threshold.
 */
const formatCompactOrTerms = (terms = [], { maxTerms = 4, maxWordsPerTerm = 4 } = {}) => {
  const seen = new Set()
  const selected = []

  for (const raw of terms) {
    const clean = String(raw || '')
      .replace(/["()]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!clean) continue
    const wordCount = clean.split(' ').length
    if (wordCount > maxWordsPerTerm) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    selected.push(/\s/.test(clean) ? `"${clean}"` : clean)
    if (selected.length >= maxTerms) break
  }

  if (!selected.length) return ''
  return selected.length === 1 ? selected[0] : `(${selected.join(' OR ')})`
}

const deriveCoreNicheTerms = (niche) => {
  const rawName = String(niche?.name || '').replace(/&/g, ' ').replace(/\s+/g, ' ').trim()
  const stem = rawName.replace(/\s+\b(for|in|on|with|and)\b\s+.*$/i, '').trim()
  const rawKeywords = Array.isArray(niche?.keywords) ? niche.keywords : []

  const candidates = []
  if (rawName) candidates.push(rawName)
  if (stem && stem.toLowerCase() !== rawName.toLowerCase() && stem.length >= 4) {
    candidates.push(stem)
  }
  for (const kw of rawKeywords) {
    if (kw) candidates.push(kw)
  }
  return candidates.length > 0 ? candidates : ['news']
}

const fetchScopedGoogleHeadlines = async (domainSources, niche, timeWindowHours) => {
  const domainMap = new Map()
  domainSources.forEach(s => {
    const dom = String(s.handles?.domain || '').toLowerCase().trim()
    if (dom) domainMap.set(dom, s)
  })

  const coreTerms = deriveCoreNicheTerms(niche)
  const broadKeywordsExpr = formatCompactOrTerms(coreTerms, { maxTerms: 4, maxWordsPerTerm: 5 }) || '"news"'
  const primaryKeywordsExpr = formatCompactOrTerms(coreTerms, { maxTerms: 2, maxWordsPerTerm: 4 }) || broadKeywordsExpr

  const defaultAngles = niche?.strictConflictFilter ? CONFLICT_QUERY_TERMS : COMPACT_TREND_TERMS
  const compactAnglesExpr =
    formatCompactOrTerms(niche?.angleQueryTerms || [], { maxTerms: 4, maxWordsPerTerm: 2 }) ||
    defaultAngles

  const whenClause = mapHoursToGoogleWhen(timeWindowHours)
  const withWhen = (q) => (whenClause ? `${q} ${whenClause}` : q)

  const queries = []
  if (niche?.slug === 'hip-hop') {
    const pureDomains = [...domainMap.keys()].filter(d => PURE_HIPHOP_DOMAINS.has(d)).slice(0, 12)
    const broadDomains = [...domainMap.keys()].filter(d => !PURE_HIPHOP_DOMAINS.has(d)).slice(0, 6)
    for (let i = 0; i < pureDomains.length; i += 6) {
      const group = pureDomains.slice(i, i + 6)
      queries.push(withWhen(`(${group.map(d => `site:${d}`).join(' OR ')}) ${CONFLICT_QUERY_TERMS}`))
    }
    if (broadDomains.length > 0) {
      queries.push(withWhen(`(${broadDomains.map(d => `site:${d}`).join(' OR ')}) ("hip hop" OR rap) ${CONFLICT_QUERY_TERMS}`))
    }
    queries.push(withWhen(`("hip hop" OR rapper) ${CONFLICT_QUERY_TERMS}`))
  } else {
    // 1. Always run an unconstrained broad Google News query so topics never starve when domains aren't news-indexed
    queries.push(withWhen(broadKeywordsExpr))
    // 2. Compact angle-enriched query (kept strictly under ~16 words)
    queries.push(withWhen(`${primaryKeywordsExpr} ${compactAnglesExpr}`))

    // 3. Publication domain queries (prioritize actual editorial publications over creator landing pages)
    if (domainMap.size > 0) {
      const orderedDomains = [...domainMap.values()]
        .sort((a, b) => {
          const aPub = a.category === 'publications' ? 1 : 0
          const bPub = b.category === 'publications' ? 1 : 0
          if (bPub !== aPub) return bPub - aPub
          return (Number(b.weight) || 1) - (Number(a.weight) || 1)
        })
        .map(s => String(s.handles.domain).toLowerCase())
        .slice(0, 10)

      for (let i = 0; i < orderedDomains.length; i += 5) {
        const group = orderedDomains.slice(i, i + 5)
        queries.push(withWhen(`(${group.map(d => `site:${d}`).join(' OR ')}) ${primaryKeywordsExpr}`))
      }
    }
  }

  const settled = await Promise.allSettled(
    queries.map(async (q) => {
      const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`
      const feed = await parser.parseURL(url)
      return (feed.items || []).slice(0, 14).map(item => {
        const sourceLabel = item.source && typeof item.source === 'object'
          ? (item.source._ || '')
          : (item.source || '')
        const sourceUrl = item.source && typeof item.source === 'object' ? (item.source.$?.url || '') : ''
        const rawTitle = stripHtml(item.title || '')
        const trailingOutlet = (rawTitle.match(/\s+[-|–—]\s+([^-|–—]{2,40})$/) || [])[1] || ''
        const matched = [...domainMap.values()].find(s =>
          sourceUrl.toLowerCase().includes(s.handles.domain.toLowerCase()) ||
          sourceLabel.toLowerCase().includes(s.name.toLowerCase()) ||
          trailingOutlet.toLowerCase().includes(s.name.toLowerCase())
        )
        return {
          id: makeId(item.guid || item.link || rawTitle),
          title: cleanSuggestedTopic(rawTitle),
          suggestedTopic: cleanSuggestedTopic(rawTitle),
          snippet: stripHtml(item.contentSnippet || '').slice(0, 220),
          sourceId: matched && matched._id ? String(matched._id) : '',
          sourceName: matched ? matched.name : (sourceLabel || trailingOutlet || niche?.name || 'News'),
          authorHandle: '',
          category: matched ? matched.category : 'publications',
          platform: 'news',
          sourceType: 'news',
          url: item.link || '',
          thumbnailUrl: '',
          publishedAt: safeDate(item.pubDate || item.isoDate),
          mediaType: 'article',
          metrics: { views: 0, likes: 0, comments: 0, reposts: 0 },
          outlierRatio: 0
        }
      })
    })
  )

  return settled.filter(r => r.status === 'fulfilled').flatMap(r => r.value)
}

const mapSocialItemToHeadline = (item, sourceLookup, explicitSourceId = '') => {
  const title = stripHtml(item.title || item.text || '').slice(0, 150)
  const fullText = stripHtml(item.text || '').slice(0, 220)
  const snippet = fullText && fullText !== title ? fullText : ''
  const metrics = item.metrics || {}
  const nameKey = String(item.sourceName || '').toLowerCase().trim()
  const handleKey = String(item.authorHandle || '').replace(/^@+/, '').toLowerCase().trim()
  const matched = sourceLookup.byName.get(nameKey) || sourceLookup.byHandle.get(handleKey) || null
  const category = matched?.category || 'culture'
  const sourceId = explicitSourceId || (matched?._id ? String(matched._id) : '')

  return {
    id: makeId(item.uid || item.url || title),
    title,
    suggestedTopic: cleanSocialSuggestedTopic(title, item.text || ''),
    snippet,
    sourceId,
    sourceName: item.sourceName || item.authorHandle || String(item.platform || 'Social').toUpperCase(),
    authorHandle: item.authorHandle || '',
    category,
    platform: item.platform,
    sourceType: 'social',
    url: item.url || '',
    thumbnailUrl: item.thumbnailUrl || '',
    publishedAt: safeDate(item.publishedAt),
    mediaType: item.mediaType || 'article',
    metrics: {
      views: Number(metrics.views || 0),
      likes: Number(metrics.likes || 0),
      comments: Number(metrics.comments || 0),
      reposts: Number(metrics.reposts || 0)
    },
    outlierRatio: Number(item.outlierRatio || 0)
  }
}

const fetchSnapshotSocialFallback = async (nicheId, sourceLookup) => {
  if (!nicheId || !SourceFeedSnapshot?.db || SourceFeedSnapshot.db.readyState !== 1) return []
  try {
    const snapshots = await SourceFeedSnapshot.find({ nicheId })
      .sort({ fetchedAt: -1 })
      .limit(20)
      .lean()
    const collected = []
    for (const snap of snapshots) {
      const snapSourceId = snap.sourceId ? String(snap.sourceId) : ''
      for (const post of (snap.items || []).slice(0, 6)) {
        if (!post.url || !(post.title || post.text)) continue
        collected.push(mapSocialItemToHeadline(post, sourceLookup, snapSourceId))
      }
    }
    return collected
  } catch {
    return []
  }
}

/**
 * Retrieves the most recent non-empty cached social items for this niche (or an identical-named sibling niche)
 * so transient Apify timeouts or monthly quota limits never blank out previously gathered social trends.
 */
const fetchLastKnownNonEmptySocialCache = async (niche) => {
  if (!niche?._id || !TrendingFeedCache?.db || TrendingFeedCache.db.readyState !== 1) return []
  try {
    const direct = await TrendingFeedCache.findOne({
      nicheId: niche._id,
      'items.0': { $exists: true }
    })
      .sort({ fetchedAt: -1 })
      .lean()
    if (direct?.items?.length) {
      const socialOnly = direct.items.filter(i => (i.platform && i.platform !== 'news') || i.sourceType === 'social')
      if (socialOnly.length > 0) return socialOnly
    }

    // Also check if user re-created a niche with the exact same name
    if (niche.name) {
      const escaped = String(niche.name).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const siblingNiches = await NicheProfile.find({
        _id: { $ne: niche._id },
        name: new RegExp(`^${escaped}$`, 'i')
      })
        .select('_id')
        .lean()

      if (siblingNiches.length > 0) {
        const sibCache = await TrendingFeedCache.findOne({
          nicheId: { $in: siblingNiches.map(s => s._id) },
          'items.0': { $exists: true }
        })
          .sort({ fetchedAt: -1 })
          .lean()
        if (sibCache?.items?.length) {
          return sibCache.items.filter(i => (i.platform && i.platform !== 'news') || i.sourceType === 'social')
        }
      }
    }
    return []
  } catch {
    return []
  }
}

const loadSavedTrendingSnapshot = async (nicheId) => {
  if (!nicheId || !TrendingFeedCache?.db || TrendingFeedCache.db.readyState !== 1) return null
  try {
    const savedDoc = await TrendingFeedCache.findOne({
      nicheId,
      bucket: SAVED_BUCKET
    }).lean()
    if (savedDoc) return savedDoc

    // Backwards-compatible fallback to any legacy bucket snapshot ('week' / 'extended' / 'day')
    const legacyDoc = await TrendingFeedCache.findOne({
      nicheId,
      'items.0': { $exists: true }
    })
      .sort({ fetchedAt: -1 })
      .lean()
    return legacyDoc || null
  } catch {
    return null
  }
}

const deduplicateForStorage = (items = [], maxItems = 180) => {
  const seenUrls = new Set()
  const seenTitles = new Set()
  const result = []
  for (const item of items) {
    if (!item || !item.title || !item.url) continue
    const cleanUrl = String(item.url || '').split('?')[0].toLowerCase()
    const titleKey = normalizeTitleKey(item.title)
    if (seenUrls.has(cleanUrl) || (titleKey && seenTitles.has(titleKey))) continue
    seenUrls.add(cleanUrl)
    if (titleKey) seenTitles.add(titleKey)
    result.push({
      id: item.id || makeId(item.url || item.title),
      title: String(item.title || '').slice(0, 220),
      suggestedTopic: String(item.suggestedTopic || item.title || '').slice(0, 180),
      snippet: String(item.snippet || '').slice(0, 260),
      sourceId: item.sourceId ? String(item.sourceId) : '',
      sourceName: String(item.sourceName || '').slice(0, 120),
      authorHandle: String(item.authorHandle || '').slice(0, 100),
      category: String(item.category || 'culture'),
      platform: item.platform || 'news',
      sourceType: item.sourceType || (item.platform === 'news' ? 'news' : 'social'),
      url: String(item.url || ''),
      thumbnailUrl: String(item.thumbnailUrl || ''),
      publishedAt: safeDate(item.publishedAt),
      mediaType: item.mediaType || 'article',
      metrics: {
        views: Number(item.metrics?.views || 0),
        likes: Number(item.metrics?.likes || 0),
        comments: Number(item.metrics?.comments || 0),
        reposts: Number(item.metrics?.reposts || 0)
      },
      outlierRatio: Number(item.outlierRatio || 0)
    })
    if (result.length >= maxItems) break
  }
  return result
}

const isQuotaErrorText = (errText = '') =>
  /monthly usage|hard limit|quota|credits\/usage limit|402/i.test(String(errText || ''))

const runSocialAdapterSafe = async (platform, fn) => {
  try {
    const res = await withTimeout(fn(), SOCIAL_ADAPTER_TIMEOUT_MS, platform)
    const items = Array.isArray(res?.items) ? res.items : []
    return {
      items,
      status: {
        platform,
        ok: Boolean(res?.ok),
        count: items.length,
        error: res?.error || '',
        note: res?.note || ''
      }
    }
  } catch (err) {
    return {
      items: [],
      status: {
        platform,
        ok: false,
        count: 0,
        error: err.message || 'Adapter failed',
        note: ''
      }
    }
  }
}

const getNewsPool = async ({ niche, activeSources, timeWindowHours, forceRefresh }) => {
  const cacheKey = `${String(niche._id)}:${timeWindowHours}`
  const cached = newsCacheByKey.get(cacheKey)
  if (!forceRefresh && cached && Date.now() < cached.expiresAt && (cached.data?.items?.length || 0) > 0) {
    return { ...cached.data, fromCache: true }
  }

  if (!forceRefresh && inflightNewsByKey.has(cacheKey)) {
    return inflightNewsByKey.get(cacheKey)
  }

  const runPromise = (async () => {
    const rssSources = activeSources.filter(s => s.handles?.rssUrl).slice(0, 8)
    const domainSources = activeSources.filter(s => s.handles?.domain)

    const tasks = [
      ...rssSources.map(src => fetchDirectRss(src)),
      fetchScopedGoogleHeadlines(domainSources, niche, timeWindowHours)
    ]

    const settled = await Promise.allSettled(tasks)
    const items = settled
      .filter(r => r.status === 'fulfilled')
      .flatMap(r => r.value)
      .filter(item => item.title && item.url)

    const payload = {
      items,
      sourcesChecked: rssSources.length + domainSources.length,
      fetchedAt: new Date().toISOString()
    }

    // Only cache non-empty news pools for the full 15m TTL
    if (items.length > 0) {
      newsCacheByKey.set(cacheKey, {
        data: payload,
        expiresAt: Date.now() + NEWS_CACHE_TTL_MS
      })
    }

    return { ...payload, fromCache: false }
  })()

  inflightNewsByKey.set(cacheKey, runPromise)
  try {
    return await runPromise
  } finally {
    inflightNewsByKey.delete(cacheKey)
  }
}

const buildSourceLookup = (activeSources = []) => {
  const byName = new Map()
  const byHandle = new Map()
  for (const s of activeSources) {
    if (s.name) byName.set(String(s.name).toLowerCase().trim(), s)
    const h = s.handles || {}
    for (const key of ['youtube', 'x', 'tiktok', 'instagram', 'facebook']) {
      const clean = String(h[key] || '').replace(/^@+/, '').toLowerCase().trim()
      if (clean && !byHandle.has(clean)) byHandle.set(clean, s)
    }
  }
  return { byName, byHandle }
}

const getSocialPool = async ({
  niche,
  activeSources,
  timeWindowHours,
  forceRefresh,
  includeSocial = 'live'
}) => {
  const sourceLookup = buildSourceLookup(activeSources)
  const apifyReady = isApifyConfigured()

  if (includeSocial === 'none') {
    return {
      items: [],
      platforms: [],
      sourcesChecked: 0,
      apifyConfigured: apifyReady,
      quotaExceeded: false,
      shouldRefreshLive: false,
      fromCache: true,
      fetchedAt: null
    }
  }

  const bucket = (timeWindowHours > 0 && timeWindowHours <= 24)
    ? 'day'
    : (timeWindowHours > 0 && timeWindowHours <= 168)
      ? 'week'
      : 'extended'
  const cacheKey = `${String(niche._id)}:${bucket}`

  // 1. Check non-empty in-memory cache first
  const memCached = socialCacheByKey.get(cacheKey)
  if (!forceRefresh && memCached && Date.now() < memCached.expiresAt && (memCached.data?.items?.length || 0) > 0) {
    return {
      ...memCached.data,
      apifyConfigured: apifyReady,
      shouldRefreshLive: false,
      fromCache: true
    }
  }

  if (!forceRefresh && bucket === 'day') {
    const weekCached = socialCacheByKey.get(`${String(niche._id)}:week`)
    if (weekCached && Date.now() < weekCached.expiresAt && (weekCached.data?.items?.length || 0) > 0) {
      const cutoff24 = Date.now() - 24 * 60 * 60 * 1000
      const fresh24 = (weekCached.data.items || []).filter(i => {
        const ts = new Date(i.publishedAt).getTime()
        return Number.isFinite(ts) && ts >= cutoff24
      })
      if (fresh24.length >= 4) {
        return {
          ...weekCached.data,
          apifyConfigured: apifyReady,
          shouldRefreshLive: false,
          fromCache: true
        }
      }
    }
  }

  // 2. Check MongoDB cache (ignoring poisoned 0-item error caches!)
  if (!forceRefresh && TrendingFeedCache?.db?.readyState === 1) {
    try {
      const dbCached = await TrendingFeedCache.findOne({
        nicheId: niche._id,
        bucket,
        expiresAt: { $gt: new Date() }
      }).lean()

      if (dbCached) {
        const cachedItems = Array.isArray(dbCached.items) ? dbCached.items : []
        const allFailed = Array.isArray(dbCached.platforms) &&
          dbCached.platforms.length > 0 &&
          dbCached.platforms.every(p => !p.ok)

        if (cachedItems.length > 0 && !allFailed) {
          const payload = {
            items: cachedItems,
            platforms: dbCached.platforms || [],
            sourcesChecked: Number(dbCached.sourcesChecked || 0),
            quotaExceeded: false,
            fetchedAt: dbCached.fetchedAt ? new Date(dbCached.fetchedAt).toISOString() : new Date().toISOString()
          }
          socialCacheByKey.set(cacheKey, {
            data: payload,
            expiresAt: new Date(dbCached.expiresAt).getTime()
          })
          return {
            ...payload,
            apifyConfigured: apifyReady,
            shouldRefreshLive: false,
            fromCache: true
          }
        }

        // Purge poisoned 0-item cache entry so it never blocks recovery
        if (cachedItems.length === 0) {
          TrendingFeedCache.deleteOne({ _id: dbCached._id }).catch(() => {})
        }
      }
    } catch {
      // Ignore cache read error and proceed
    }
  }

  const nicheQuery = buildSocialNicheQuery(niche)
  const crawlWindowHours = bucket === 'day'
    ? 24
    : (bucket === 'week' ? 168 : (timeWindowHours === 0 ? 0 : 720))

  // Check cached Apify billing state (0 credits, instant) so we don't fire 4 doomed runs when cap is exceeded
  const billing = apifyReady ? await fetchApifyAccountBilling().catch(() => null) : null
  const billingCapExceeded = Boolean(billing?.ok && billing?.limitExceeded)

  // Fast 'cached' first-paint mode OR unconfigured/quota-exceeded fallback:
  // Always serves free $0 YouTube trends (~1.2s) + snapshots + last non-empty cached social items!
  if (includeSocial === 'cached' || !apifyReady || billingCapExceeded) {
    const [snapshotFallback, staleSocialItems, freeYtRaw] = await Promise.all([
      fetchSnapshotSocialFallback(niche._id, sourceLookup),
      fetchLastKnownNonEmptySocialCache(niche),
      fetchYouTubeViaYtSearch({
        topic: nicheQuery,
        sources: activeSources,
        limit: 12,
        timeWindowHours: crawlWindowHours
      })
    ])

    const freeYtHeadlines = freeYtRaw.map(item => mapSocialItemToHeadline(item, sourceLookup))
    const mergedFallback = [...freeYtHeadlines, ...staleSocialItems, ...snapshotFallback]

    return {
      items: mergedFallback,
      platforms: SOCIAL_PLATFORMS.map(p => ({
        platform: p,
        ok: p === 'youtube' ? freeYtHeadlines.length > 0 : false,
        count: mergedFallback.filter(i => i.platform === p).length,
        error: billingCapExceeded
          ? 'Apify monthly usage limit reached'
          : (apifyReady ? '' : 'APIFY_API_TOKEN is not configured'),
        note: p === 'youtube' && freeYtHeadlines.length > 0
          ? 'Loaded via free YouTube search'
          : (billingCapExceeded ? 'Using cached social posts while Apify monthly limit is reached' : 'Cached snapshot')
      })),
      sourcesChecked: activeSources.length,
      apifyConfigured: apifyReady,
      quotaExceeded: billingCapExceeded,
      shouldRefreshLive: false,
      fromCache: true,
      fetchedAt: mergedFallback.length > 0 ? new Date().toISOString() : null
    }
  }

  // Coalesce concurrent live social refreshes for the same niche+bucket (prevents exceeding Apify's 5-job concurrency limit!)
  const inflightKey = `${cacheKey}:${forceRefresh ? 'force' : 'auto'}`
  if (inflightSocialByKey.has(inflightKey)) {
    return inflightSocialByKey.get(inflightKey)
  }

  const livePromise = (async () => {
    const socialSourcesCount = activeSources.filter(s =>
      s.handles?.youtube || s.handles?.x || s.handles?.tiktok || s.handles?.instagram || s.handles?.facebook
    ).length

    const [snapshotFallback, staleSocialItems, freeYtRaw, xRes, ttRes, igRes, fbRes] = await Promise.all([
      fetchSnapshotSocialFallback(niche._id, sourceLookup),
      fetchLastKnownNonEmptySocialCache(niche),
      // Use fast $0 yt-search for YouTube trends (~1.2s, 0 Apify job slots used, never times out at 38s!)
      fetchYouTubeViaYtSearch({
        topic: nicheQuery,
        sources: activeSources,
        limit: 12,
        timeWindowHours: crawlWindowHours
      }),
      runSocialAdapterSafe('x', () =>
        fetchX({
          topic: nicheQuery,
          sources: activeSources,
          limit: 12,
          timeWindowHours: crawlWindowHours || 720,
          includeUnfilteredHandles: true
        })
      ),
      runSocialAdapterSafe('tiktok', () =>
        fetchTikTok({
          topic: nicheQuery,
          sources: activeSources,
          limit: 12,
          timeWindowHours: crawlWindowHours
        })
      ),
      runSocialAdapterSafe('instagram', () =>
        fetchInstagram({
          topic: nicheQuery,
          sources: activeSources,
          limit: 12
        })
      ),
      runSocialAdapterSafe('facebook', () =>
        fetchFacebook({
          topic: nicheQuery,
          sources: activeSources,
          limit: 10
        })
      )
    ])

    const ytRes = {
      items: freeYtRaw,
      status: {
        platform: 'youtube',
        ok: freeYtRaw.length > 0,
        count: freeYtRaw.length,
        error: '',
        note: freeYtRaw.length > 0 ? `Loaded ${freeYtRaw.length} YouTube videos ($0 free search).` : ''
      }
    }

    const apifyResults = [xRes, ttRes, igRes, fbRes]
    const allResults = [ytRes, ...apifyResults]
    const hitQuotaError = apifyResults.some(r => isQuotaErrorText(r.status?.error))

    const liveItems = allResults
      .flatMap(r => r.items)
      .filter(item => item && item.url && (item.title || item.text))
      .map(item => mapSocialItemToHeadline(item, sourceLookup))

    const apifyReturnedAny = apifyResults.some(r => r.items.length > 0)
    const mergedItems = apifyReturnedAny
      ? [...liveItems, ...snapshotFallback]
      : [...liveItems, ...staleSocialItems, ...snapshotFallback]

    const platforms = allResults.map(r => r.status)
    const fetchedAt = new Date()
    const expiresAt = new Date(fetchedAt.getTime() + SOCIAL_CACHE_TTL_MS)

    const payload = {
      items: mergedItems,
      platforms,
      sourcesChecked: socialSourcesCount,
      quotaExceeded: hitQuotaError,
      fetchedAt: fetchedAt.toISOString()
    }

    // Never poison MongoDB / memory cache for 45m when Apify failed with 0 social items
    if (apifyReturnedAny || mergedItems.length >= 6) {
      const ttlMs = apifyReturnedAny ? SOCIAL_CACHE_TTL_MS : 10 * 60 * 1000
      const effectiveExpiresAt = new Date(fetchedAt.getTime() + ttlMs)

      socialCacheByKey.set(cacheKey, {
        data: payload,
        expiresAt: effectiveExpiresAt.getTime()
      })
    }

    return {
      ...payload,
      apifyConfigured: true,
      shouldRefreshLive: false,
      fromCache: false
    }
  })()

  inflightSocialByKey.set(inflightKey, livePromise)
  try {
    return await livePromise
  } finally {
    inflightSocialByKey.delete(inflightKey)
  }
}

const computeTrendScore = (item, strictConflictFilter) => {
  const ageHours = Math.max(0.5, (Date.now() - new Date(item.publishedAt).getTime()) / (1000 * 60 * 60))
  const recencyBonus = ageHours <= 12 ? 6 : ageHours <= 24 ? 5 : ageHours <= 72 ? 3.5 : ageHours <= 168 ? 2 : 0.6

  const m = item.metrics || {}
  const engagementTotal =
    Number(m.views || 0) * 0.01 +
    Number(m.likes || 0) * 2 +
    Number(m.comments || 0) * 3 +
    Number(m.reposts || 0) * 4
  const engagementBonus = engagementTotal > 0 ? Math.log10(engagementTotal + 10) : 0

  const outlierRatio = Number(item.outlierRatio || 0)
  const outlierBonus = outlierRatio > 1 ? Math.min(4.5, Math.log2(outlierRatio + 1) * 1.6) : 0
  const conflictBonus = strictConflictFilter ? Number(item.conflictScore || 0) * 1.5 : Number(item.conflictScore || 0) * 0.2

  return Number((recencyBonus + engagementBonus + outlierBonus + conflictBonus).toFixed(2))
}

const interleaveBalanced = (items, limit, strictConflictFilter = false) => {
  const byPlatform = new Map()
  const order = ['news', 'youtube', 'x', 'tiktok', 'instagram', 'facebook']
  for (const p of order) byPlatform.set(p, [])

  for (const item of items) {
    const bucket = byPlatform.get(item.platform) || byPlatform.get('news')
    bucket.push(item)
  }

  for (const [platform, arr] of byPlatform.entries()) {
    arr.sort((a, b) => {
      if (strictConflictFilter && b.conflictScore !== a.conflictScore) {
        return b.conflictScore - a.conflictScore
      }
      if (platform !== 'news' && b.trendScore !== a.trendScore) {
        return b.trendScore - a.trendScore
      }
      return new Date(b.publishedAt) - new Date(a.publishedAt)
    })
  }

  const activeSocial = SOCIAL_PLATFORMS.filter(p => (byPlatform.get(p) || []).length > 0)
  const newsBucket = byPlatform.get('news') || []

  const result = []
  const seenUrls = new Set()
  const seenTitles = new Set()
  const perSourceCount = new Map()

  const tryPush = (item) => {
    if (!item || result.length >= limit) return false
    const cleanUrl = String(item.url || '').split('?')[0].toLowerCase()
    const titleKey = normalizeTitleKey(item.title)
    if (seenUrls.has(cleanUrl) || (titleKey && seenTitles.has(titleKey))) return false

    const srcKey = `${item.platform}:${String(item.sourceName || '').toLowerCase()}`
    const srcCount = perSourceCount.get(srcKey) || 0
    if (srcCount >= 3) return false

    seenUrls.add(cleanUrl)
    if (titleKey) seenTitles.add(titleKey)
    perSourceCount.set(srcKey, srcCount + 1)
    result.push(item)
    return true
  }

  const cursors = new Map()
  order.forEach(p => cursors.set(p, 0))

  const popNextFrom = (platform) => {
    const arr = byPlatform.get(platform) || []
    let idx = cursors.get(platform) || 0
    while (idx < arr.length) {
      const candidate = arr[idx]
      idx += 1
      cursors.set(platform, idx)
      if (tryPush(candidate)) return true
    }
    return false
  }

  let safety = 0
  while (result.length < limit && safety < 300) {
    safety += 1
    let addedAny = false

    if (activeSocial.length === 0) {
      if (popNextFrom('news')) addedAny = true
    } else {
      let socialAddedThisRound = 0
      for (const p of activeSocial) {
        if (result.length >= limit) break
        if (popNextFrom(p)) {
          addedAny = true
          socialAddedThisRound += 1
          if (socialAddedThisRound % 2 === 1 && newsBucket.length > 0) {
            if (popNextFrom('news')) addedAny = true
          }
        }
      }
      if (result.length < limit && popNextFrom('news')) {
        addedAny = true
      }
    }

    if (!addedAny) break
  }

  return result
}

const getSuggestedHeadlines = async ({
  nicheId = null,
  forceRefresh = false,
  limit = 36,
  timeWindowHours = 168,
  includeSocial = 'cached'
} = {}) => {
  ensureNoTtlIndex()
  const normalizedHours = normalizeTimeWindowHours(timeWindowHours)
  const apifyReady = isApifyConfigured()

  if (!nicheId) {
    return {
      nicheId: null,
      nicheName: '',
      timeWindowHours: normalizedHours,
      headlines: [],
      totalSavedItems: 0,
      hasSavedSnapshot: false,
      lastRefreshedAt: null,
      savedTimeWindowHours: null,
      countsByPlatform: {},
      sourcesChecked: 0,
      socialStatus: {
        apifyConfigured: apifyReady,
        socialConfigured: apifyReady,
        quotaExceeded: false,
        shouldRefreshLive: false,
        fromCache: true,
        fetchedAt: null,
        platforms: []
      },
      fetchedAt: null,
      fromCache: true
    }
  }

  const niche = await NicheProfile.findById(nicheId).lean()
  if (!niche) {
    return {
      nicheId: null,
      nicheName: '',
      timeWindowHours: normalizedHours,
      headlines: [],
      totalSavedItems: 0,
      hasSavedSnapshot: false,
      lastRefreshedAt: null,
      savedTimeWindowHours: null,
      countsByPlatform: {},
      sourcesChecked: 0,
      socialStatus: {
        apifyConfigured: apifyReady,
        socialConfigured: apifyReady,
        quotaExceeded: false,
        shouldRefreshLive: false,
        fromCache: true,
        fetchedAt: null,
        platforms: []
      },
      fetchedAt: null,
      fromCache: true
    }
  }

  let allNicheSources = niche.userId
    ? await TrackedSource.find({ userId: niche.userId, nicheId: niche._id }).lean()
    : []
  if (allNicheSources.length === 0) {
    allNicheSources = await TrackedSource.find({ nicheId: niche._id }).lean()
  }
  const activeSources = allNicheSources.filter(s => s.isActive !== false)
  const inactiveSourceIds = new Set(
    allNicheSources.filter(s => s.isActive === false).map(s => String(s._id))
  )

  let combinedRaw = []
  let sourcesChecked = 0
  let fetchedAtIso = null
  let hasSavedSnapshot = false
  let savedTimeWindowHours = null
  let socialStatus = {
    apifyConfigured: apifyReady,
    socialConfigured: apifyReady,
    quotaExceeded: false,
    shouldRefreshLive: false,
    fromCache: true,
    fetchedAt: null,
    platforms: []
  }

  // Passive read (default): NEVER trigger Apify, RSS, Google News, or YouTube scrapes automatically.
  // Always serve the last persisted snapshot until the user explicitly chooses to refresh.
  if (!forceRefresh) {
    const savedDoc = await loadSavedTrendingSnapshot(niche._id)
    if (savedDoc) {
      hasSavedSnapshot = true
      savedTimeWindowHours = savedDoc.timeWindowHours ?? null
      fetchedAtIso = savedDoc.fetchedAt ? new Date(savedDoc.fetchedAt).toISOString() : null
      sourcesChecked = Number(savedDoc.sourcesChecked || 0)
      combinedRaw = (Array.isArray(savedDoc.items) ? savedDoc.items : [])
        .filter(item => item && item.title && item.url)
        .filter(item => !item.sourceId || !inactiveSourceIds.has(String(item.sourceId)))
      socialStatus = {
        apifyConfigured: apifyReady,
        socialConfigured: apifyReady,
        quotaExceeded: Boolean(savedDoc.quotaExceeded),
        shouldRefreshLive: false,
        fromCache: true,
        fetchedAt: fetchedAtIso,
        platforms: Array.isArray(savedDoc.platforms) ? savedDoc.platforms : []
      }
    }
  } else {
    // Explicit user-initiated refresh: fetch fresh News/RSS + Social (Apify / free YouTube) and persist permanently.
    const effectiveIncludeSocial = includeSocial === 'none' ? 'none' : 'live'
    const [newsPool, socialPool] = await Promise.all([
      getNewsPool({
        niche,
        activeSources,
        timeWindowHours: normalizedHours,
        forceRefresh: true
      }),
      getSocialPool({
        niche,
        activeSources,
        timeWindowHours: normalizedHours,
        forceRefresh: true,
        includeSocial: effectiveIncludeSocial
      })
    ])

    combinedRaw = [...newsPool.items, ...socialPool.items]
      .filter(item => item && item.title && item.url)

    sourcesChecked = newsPool.sourcesChecked + socialPool.sourcesChecked
    const now = new Date()
    fetchedAtIso = now.toISOString()
    savedTimeWindowHours = normalizedHours
    socialStatus = {
      apifyConfigured: socialPool.apifyConfigured,
      socialConfigured: Boolean(socialPool.apifyConfigured),
      quotaExceeded: Boolean(socialPool.quotaExceeded),
      shouldRefreshLive: false,
      fromCache: false,
      fetchedAt: fetchedAtIso,
      platforms: socialPool.platforms || []
    }

    const itemsToPersist = deduplicateForStorage(combinedRaw, 180)
    if (itemsToPersist.length > 0 && TrendingFeedCache?.db?.readyState === 1) {
      hasSavedSnapshot = true
      await TrendingFeedCache.findOneAndUpdate(
        { nicheId: niche._id, bucket: SAVED_BUCKET },
        {
          $set: {
            items: itemsToPersist,
            platforms: socialPool.platforms || [],
            sourcesChecked,
            timeWindowHours: normalizedHours,
            quotaExceeded: Boolean(socialPool.quotaExceeded),
            fetchedAt: now
          },
          $unset: { expiresAt: '' }
        },
        { upsert: true }
      ).catch(() => {})
    } else {
      // If upstream returned 0 items (e.g., transient error), fall back to previously saved snapshot without wiping it
      const existingSaved = await loadSavedTrendingSnapshot(niche._id)
      if (existingSaved && Array.isArray(existingSaved.items) && existingSaved.items.length > 0) {
        hasSavedSnapshot = true
        savedTimeWindowHours = existingSaved.timeWindowHours ?? null
        fetchedAtIso = existingSaved.fetchedAt ? new Date(existingSaved.fetchedAt).toISOString() : fetchedAtIso
        combinedRaw = existingSaved.items
          .filter(item => item && item.title && item.url)
          .filter(item => !item.sourceId || !inactiveSourceIds.has(String(item.sourceId)))
      }
    }
  }

  const totalSavedItems = combinedRaw.length
  const cutoffMs = normalizedHours > 0 ? Date.now() - normalizedHours * 60 * 60 * 1000 : 0
  const timeFiltered = cutoffMs > 0
    ? combinedRaw.filter(item => {
        const ts = new Date(item.publishedAt).getTime()
        return Number.isFinite(ts) && ts >= cutoffMs
      })
    : combinedRaw

  const allScored = timeFiltered.map(item => {
    const conflict = scoreConflict(item.title, item.snippet)
    const enriched = {
      ...item,
      ...conflict
    }
    enriched.trendScore = computeTrendScore(enriched, Boolean(niche.strictConflictFilter))
    return enriched
  })

  let filteredCandidates = allScored
  if (niche.strictConflictFilter) {
    const conflictNews = allScored.filter(i => i.sourceType === 'news' && i.hasConflict)
    const conflictSocial = allScored.filter(i => i.sourceType === 'social' && i.hasConflict)
    const otherSocial = allScored
      .filter(i => i.sourceType === 'social' && !i.hasConflict)
      .sort((a, b) => b.trendScore - a.trendScore)
    const socialSelected = conflictSocial.length >= 6
      ? conflictSocial
      : [...conflictSocial, ...otherSocial.slice(0, Math.max(0, 8 - conflictSocial.length))]
    filteredCandidates = [...conflictNews, ...socialSelected]
  }

  const curated = interleaveBalanced(filteredCandidates, limit, Boolean(niche.strictConflictFilter))

  const countsByPlatform = curated.reduce((acc, item) => {
    const key = item.platform || 'news'
    acc[key] = (acc[key] || 0) + 1
    return acc
  }, {})

  return {
    nicheId: niche._id,
    nicheName: niche.name,
    timeWindowHours: normalizedHours,
    headlines: curated,
    totalSavedItems,
    hasSavedSnapshot,
    lastRefreshedAt: fetchedAtIso,
    savedTimeWindowHours,
    countsByPlatform,
    sourcesChecked,
    socialStatus,
    fetchedAt: fetchedAtIso,
    fromCache: !forceRefresh
  }
}

module.exports = { getSuggestedHeadlines, invalidateHeadlineCache, removeSourceFromHeadlineCache }
