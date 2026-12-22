const Parser = require('rss-parser')
const crypto = require('crypto')
const NicheProfile = require('../models/nicheProfileModel')
const TrackedSource = require('../models/trackedSourceModel')
const SourceFeedSnapshot = require('../models/sourceFeedSnapshotModel')
const TrendingFeedCache = require('../models/trendingFeedCacheModel')
const { fetchYouTube } = require('../adapters/apifyYoutubeAdapter')
const { fetchX } = require('../adapters/apifyXAdapter')
const { fetchTikTok } = require('../adapters/apifyTikTokAdapter')
const { fetchInstagram } = require('../adapters/apifyInstagramAdapter')
const { fetchFacebook } = require('../adapters/apifyFacebookAdapter')
const { isApifyConfigured } = require('../utils/apifyClient')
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

const newsCacheByKey = new Map()
const socialCacheByKey = new Map()

const withTimeout = (promise, ms, label) =>
  Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    )
  ])

const cleanSuggestedTopic = (rawTitle = '') => {
  // Strip trailing outlet suffixes like " - Complex", " | HipHopDX", " – XXL"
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

const CONFLICT_QUERY_TERMS = '(beef OR diss OR feud OR slams OR blasts OR "calls out" OR "claps back" OR exposed OR lawsuit OR sued OR arrested OR indicted OR backlash OR controversy OR scandal OR accuses OR fight OR brawl)'
const GENERAL_TREND_QUERY_TERMS = '(breakthrough OR launch OR announced OR trend OR strategy OR "case study" OR update OR growth OR guide OR viral OR record OR new)'

const invalidateHeadlineCache = (nicheId) => {
  if (!nicheId) return
  const prefix = `${String(nicheId)}:`
  for (const key of newsCacheByKey.keys()) {
    if (key.startsWith(prefix)) newsCacheByKey.delete(key)
  }
  for (const key of socialCacheByKey.keys()) {
    if (key.startsWith(prefix)) socialCacheByKey.delete(key)
  }
  if (TrendingFeedCache?.db?.readyState === 1) {
    TrendingFeedCache.deleteMany({ nicheId }).catch(() => {})
  }
}

const formatOrTerms = (terms = []) => {
  const cleaned = terms.map(t => String(t || '').trim()).filter(Boolean).slice(0, 16)
  if (!cleaned.length) return ''
  return `(${cleaned.map(t => (/\s/.test(t) ? `"${t}"` : t)).join(' OR ')})`
}

const fetchScopedGoogleHeadlines = async (domainSources, niche, timeWindowHours) => {
  const domainMap = new Map()
  domainSources.forEach(s => domainMap.set(s.handles.domain.toLowerCase(), s))

  const defaultTerms = niche?.strictConflictFilter ? CONFLICT_QUERY_TERMS : GENERAL_TREND_QUERY_TERMS
  const angleTermsExpr = formatOrTerms(niche?.angleQueryTerms) || defaultTerms
  const nicheKeywordsExpr = formatOrTerms(niche?.keywords?.length ? niche.keywords : [niche?.name || 'news'])
  const whenClause = mapHoursToGoogleWhen(timeWindowHours)
  const withWhen = (q) => (whenClause ? `${q} ${whenClause}` : q)

  const queries = []
  if (niche?.slug === 'hip-hop') {
    const pureDomains = [...domainMap.keys()].filter(d => PURE_HIPHOP_DOMAINS.has(d)).slice(0, 12)
    const broadDomains = [...domainMap.keys()].filter(d => !PURE_HIPHOP_DOMAINS.has(d)).slice(0, 8)
    for (let i = 0; i < pureDomains.length; i += 6) {
      const group = pureDomains.slice(i, i + 6)
      queries.push(withWhen(`(${group.map(d => `site:${d}`).join(' OR ')}) ${angleTermsExpr}`))
    }
    if (broadDomains.length > 0) {
      queries.push(withWhen(`(${broadDomains.map(d => `site:${d}`).join(' OR ')}) ${nicheKeywordsExpr} ${angleTermsExpr}`))
    }
  } else if (domainMap.size > 0) {
    const allDomains = [...domainMap.keys()].slice(0, 12)
    for (let i = 0; i < allDomains.length; i += 6) {
      const group = allDomains.slice(i, i + 6)
      queries.push(withWhen(`(${group.map(d => `site:${d}`).join(' OR ')}) ${nicheKeywordsExpr}`))
    }
    queries.push(withWhen(`${nicheKeywordsExpr} ${angleTermsExpr}`))
  } else {
    queries.push(withWhen(`${nicheKeywordsExpr} ${angleTermsExpr}`))
    queries.push(withWhen(`${nicheKeywordsExpr}`))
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
  if (!forceRefresh && cached && Date.now() < cached.expiresAt) {
    return { ...cached.data, fromCache: true }
  }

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

  newsCacheByKey.set(cacheKey, {
    data: payload,
    expiresAt: Date.now() + NEWS_CACHE_TTL_MS
  })

  return { ...payload, fromCache: false }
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

  if (includeSocial === 'none') {
    return {
      items: [],
      platforms: [],
      sourcesChecked: 0,
      apifyConfigured: isApifyConfigured(),
      fromCache: true,
      fetchedAt: null
    }
  }

  // Bucket Apify crawls into 'day' (<= 24h), 'week' (<= 7d), or 'extended' (30d / Any time)
  const bucket = (timeWindowHours > 0 && timeWindowHours <= 24)
    ? 'day'
    : (timeWindowHours > 0 && timeWindowHours <= 168)
      ? 'week'
      : 'extended'
  const cacheKey = `${String(niche._id)}:${bucket}`

  // 1. Check in-memory cache first
  const memCached = socialCacheByKey.get(cacheKey)
  if (!forceRefresh && memCached && Date.now() < memCached.expiresAt) {
    return { ...memCached.data, apifyConfigured: isApifyConfigured(), fromCache: true }
  }

  // Fast reuse: if user switched to 24h and 'week' cache already has fresh 24h social posts, reuse without billing Apify
  if (!forceRefresh && bucket === 'day') {
    const weekCached = socialCacheByKey.get(`${String(niche._id)}:week`)
    if (weekCached && Date.now() < weekCached.expiresAt) {
      const cutoff24 = Date.now() - 24 * 60 * 60 * 1000
      const fresh24 = (weekCached.data.items || []).filter(i => {
        const ts = new Date(i.publishedAt).getTime()
        return Number.isFinite(ts) && ts >= cutoff24
      })
      if (fresh24.length >= 6) {
        return { ...weekCached.data, apifyConfigured: isApifyConfigured(), fromCache: true }
      }
    }
  }

  // 2. Check MongoDB cache (survives restarts & avoids duplicate Apify charges)
  if (!forceRefresh && TrendingFeedCache?.db?.readyState === 1) {
    try {
      const dbCached = await TrendingFeedCache.findOne({
        nicheId: niche._id,
        bucket,
        expiresAt: { $gt: new Date() }
      }).lean()
      if (dbCached) {
        const hadTokenErr = isApifyConfigured() &&
          Array.isArray(dbCached.platforms) &&
          dbCached.platforms.some(p => String(p.error || '').includes('APIFY_API_TOKEN'))
        if (!hadTokenErr) {
          const payload = {
            items: dbCached.items || [],
            platforms: dbCached.platforms || [],
            sourcesChecked: Number(dbCached.sourcesChecked || 0),
            fetchedAt: dbCached.fetchedAt ? new Date(dbCached.fetchedAt).toISOString() : new Date().toISOString()
          }
          socialCacheByKey.set(cacheKey, {
            data: payload,
            expiresAt: new Date(dbCached.expiresAt).getTime()
          })
          return { ...payload, apifyConfigured: isApifyConfigured(), fromCache: true }
        }
      }
    } catch {
      // Ignore cache read error and proceed
    }
  }

  const snapshotFallback = await fetchSnapshotSocialFallback(niche._id, sourceLookup)

  if (includeSocial === 'cached' || !isApifyConfigured()) {
    return {
      items: snapshotFallback,
      platforms: SOCIAL_PLATFORMS.map(p => ({
        platform: p,
        ok: false,
        count: snapshotFallback.filter(i => i.platform === p).length,
        error: isApifyConfigured() ? '' : 'APIFY_API_TOKEN is not configured',
        note: isApifyConfigured() ? 'Loaded from cached snapshots' : 'Set APIFY_API_TOKEN to pull live social trends.'
      })),
      sourcesChecked: 0,
      apifyConfigured: isApifyConfigured(),
      fromCache: true,
      fetchedAt: snapshotFallback.length > 0 ? new Date().toISOString() : null
    }
  }

  const nicheQuery = buildSocialNicheQuery(niche)
  const crawlWindowHours = bucket === 'day'
    ? 24
    : (bucket === 'week' ? 168 : (timeWindowHours === 0 ? 0 : 720))

  const socialSourcesCount = activeSources.filter(s =>
    s.handles?.youtube || s.handles?.x || s.handles?.tiktok || s.handles?.instagram || s.handles?.facebook
  ).length

  const results = await Promise.all([
    runSocialAdapterSafe('youtube', () =>
      fetchYouTube({
        topic: nicheQuery,
        sources: activeSources,
        limit: 12,
        timeWindowHours: crawlWindowHours,
        skipTranscripts: true
      })
    ),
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

  const liveItems = results
    .flatMap(r => r.items)
    .filter(item => item && item.url && (item.title || item.text))
    .map(item => mapSocialItemToHeadline(item, sourceLookup))

  const mergedItems = [...liveItems, ...snapshotFallback]
  const platforms = results.map(r => r.status)
  const fetchedAt = new Date()
  const expiresAt = new Date(fetchedAt.getTime() + SOCIAL_CACHE_TTL_MS)

  const payload = {
    items: mergedItems,
    platforms,
    sourcesChecked: socialSourcesCount,
    fetchedAt: fetchedAt.toISOString()
  }

  socialCacheByKey.set(cacheKey, {
    data: payload,
    expiresAt: expiresAt.getTime()
  })

  if (TrendingFeedCache?.db?.readyState === 1) {
    TrendingFeedCache.findOneAndUpdate(
      { nicheId: niche._id, bucket },
      {
        $set: {
          items: mergedItems.slice(0, 120),
          platforms,
          sourcesChecked: socialSourcesCount,
          fetchedAt,
          expiresAt
        }
      },
      { upsert: true }
    ).catch(() => {})
  }

  return {
    ...payload,
    apifyConfigured: true,
    fromCache: false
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

  // Sort each platform bucket with a strictly transitive comparator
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

  // Round-robin interleave: alternate social & news so the top slots always mix blogs/RSS + social platforms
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

  // Interleave cycle: pull 1 from each active social platform and 1 from news every 2 social items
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
  includeSocial = 'live'
} = {}) => {
  const normalizedHours = normalizeTimeWindowHours(timeWindowHours)

  if (!nicheId) {
    return {
      nicheId: null,
      nicheName: '',
      timeWindowHours: normalizedHours,
      headlines: [],
      countsByPlatform: {},
      sourcesChecked: 0,
      socialStatus: {
        apifyConfigured: isApifyConfigured(),
        fromCache: true,
        fetchedAt: null,
        platforms: []
      },
      fetchedAt: new Date().toISOString(),
      fromCache: false
    }
  }

  const niche = await NicheProfile.findById(nicheId).lean()
  if (!niche) {
    return {
      nicheId: null,
      nicheName: '',
      timeWindowHours: normalizedHours,
      headlines: [],
      countsByPlatform: {},
      sourcesChecked: 0,
      socialStatus: {
        apifyConfigured: isApifyConfigured(),
        fromCache: true,
        fetchedAt: null,
        platforms: []
      },
      fetchedAt: new Date().toISOString(),
      fromCache: false
    }
  }

  let activeSources = niche.userId
    ? await TrackedSource.find({ userId: niche.userId, nicheId: niche._id, isActive: true }).lean()
    : []
  if (activeSources.length === 0) {
    activeSources = await TrackedSource.find({ nicheId: niche._id, isActive: true }).lean()
  }

  const [newsPool, socialPool] = await Promise.all([
    getNewsPool({
      niche,
      activeSources,
      timeWindowHours: normalizedHours,
      forceRefresh
    }),
    getSocialPool({
      niche,
      activeSources,
      timeWindowHours: normalizedHours,
      forceRefresh,
      includeSocial
    })
  ])

  const combinedRaw = [...newsPool.items, ...socialPool.items]
    .filter(item => item && item.title && item.url)

  // Strictly enforce selected time window when > 0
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
    // Always prioritize conflict-matched social posts; backfill with top viral niche social posts if needed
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
    countsByPlatform,
    sourcesChecked: newsPool.sourcesChecked + socialPool.sourcesChecked,
    socialStatus: {
      apifyConfigured: socialPool.apifyConfigured,
      fromCache: socialPool.fromCache,
      fetchedAt: socialPool.fetchedAt,
      platforms: socialPool.platforms
    },
    fetchedAt: new Date().toISOString(),
    fromCache: Boolean(newsPool.fromCache && socialPool.fromCache)
  }
}

module.exports = { getSuggestedHeadlines, invalidateHeadlineCache }
