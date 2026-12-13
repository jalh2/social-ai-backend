const Parser = require('rss-parser')
const crypto = require('crypto')
const NicheProfile = require('../models/nicheProfileModel')
const TrackedSource = require('../models/trackedSourceModel')
const { stripHtml, safeDate } = require('../utils/normalizeItem')
const { scoreConflict } = require('../utils/conflictScorer')

const parser = new Parser({
  timeout: 7000,
  headers: {
    'User-Agent': 'Mozilla/5.0 (compatible; SocialAI-ResearchDesk/2.0)'
  }
})

const CACHE_TTL_MS = 15 * 60 * 1000
const cacheByNiche = new Map()

const cleanSuggestedTopic = (rawTitle = '') => {
  // Strip trailing outlet suffixes like " - Complex", " | HipHopDX", " – XXL"
  const stripped = stripHtml(rawTitle)
    .replace(/\s+[-|–—]\s+[^-|–—]{2,40}$/, '')
    .trim()
  return stripped.length >= 10 ? stripped : stripHtml(rawTitle)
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

const fetchDirectRss = async (source) => {
  const feed = await parser.parseURL(source.handles.rssUrl)
  return (feed.items || []).slice(0, 4).map(item => {
    const title = stripHtml(item.title || '')
    return {
      id: makeId(item.guid || item.link || title),
      title,
      suggestedTopic: cleanSuggestedTopic(title),
      snippet: stripHtml(item.contentSnippet || item.content || '').slice(0, 220),
      sourceName: source.name,
      category: source.category,
      platform: 'news',
      url: item.link || '',
      thumbnailUrl: item.enclosure?.url || '',
      publishedAt: safeDate(item.pubDate || item.isoDate)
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
  cacheByNiche.delete(String(nicheId))
}

const formatOrTerms = (terms = []) => {
  const cleaned = terms.map(t => String(t || '').trim()).filter(Boolean).slice(0, 16)
  if (!cleaned.length) return ''
  return `(${cleaned.map(t => (/\s/.test(t) ? `"${t}"` : t)).join(' OR ')})`
}

const fetchScopedGoogleHeadlines = async (domainSources, niche) => {
  const domainMap = new Map()
  domainSources.forEach(s => domainMap.set(s.handles.domain.toLowerCase(), s))

  const defaultTerms = niche?.strictConflictFilter ? CONFLICT_QUERY_TERMS : GENERAL_TREND_QUERY_TERMS
  const angleTermsExpr = formatOrTerms(niche?.angleQueryTerms) || defaultTerms
  const nicheKeywordsExpr = formatOrTerms(niche?.keywords?.length ? niche.keywords : [niche?.name || 'news'])

  const queries = []
  if (niche?.slug === 'hip-hop') {
    const pureDomains = [...domainMap.keys()].filter(d => PURE_HIPHOP_DOMAINS.has(d)).slice(0, 12)
    const broadDomains = [...domainMap.keys()].filter(d => !PURE_HIPHOP_DOMAINS.has(d)).slice(0, 8)
    for (let i = 0; i < pureDomains.length; i += 6) {
      const group = pureDomains.slice(i, i + 6)
      queries.push(`(${group.map(d => `site:${d}`).join(' OR ')}) ${angleTermsExpr} when:7d`)
    }
    if (broadDomains.length > 0) {
      queries.push(`(${broadDomains.map(d => `site:${d}`).join(' OR ')}) ${nicheKeywordsExpr} ${angleTermsExpr} when:7d`)
    }
  } else if (domainMap.size > 0) {
    const allDomains = [...domainMap.keys()].slice(0, 12)
    for (let i = 0; i < allDomains.length; i += 6) {
      const group = allDomains.slice(i, i + 6)
      queries.push(`(${group.map(d => `site:${d}`).join(' OR ')}) ${nicheKeywordsExpr} when:7d`)
    }
    queries.push(`${nicheKeywordsExpr} ${angleTermsExpr} when:7d`)
  } else {
    queries.push(`${nicheKeywordsExpr} ${angleTermsExpr} when:7d`)
    queries.push(`${nicheKeywordsExpr} when:7d`)
  }

  const settled = await Promise.allSettled(
    queries.map(async (q) => {
      const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`
      const feed = await parser.parseURL(url)
      return (feed.items || []).slice(0, 12).map(item => {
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
          sourceName: matched ? matched.name : (sourceLabel || trailingOutlet || niche?.name || 'News'),
          category: matched ? matched.category : 'publications',
          platform: 'news',
          url: item.link || '',
          thumbnailUrl: '',
          publishedAt: safeDate(item.pubDate || item.isoDate)
        }
      })
    })
  )

  return settled.filter(r => r.status === 'fulfilled').flatMap(r => r.value)
}

const getSuggestedHeadlines = async ({ nicheId = null, forceRefresh = false, limit = 24 } = {}) => {
  if (!nicheId) {
    return {
      nicheId: null,
      nicheName: '',
      headlines: [],
      sourcesChecked: 0,
      fetchedAt: new Date().toISOString(),
      fromCache: false
    }
  }

  const niche = await NicheProfile.findById(nicheId).lean()
  if (!niche) {
    return {
      nicheId: null,
      nicheName: '',
      headlines: [],
      sourcesChecked: 0,
      fetchedAt: new Date().toISOString(),
      fromCache: false
    }
  }

  const cacheKey = String(niche._id)
  const cached = cacheByNiche.get(cacheKey)
  if (!forceRefresh && cached && Date.now() < cached.expiresAt) {
    return { ...cached.data, fromCache: true }
  }

  let activeSources = niche.userId
    ? await TrackedSource.find({ userId: niche.userId, nicheId: niche._id, isActive: true }).lean()
    : []
  if (activeSources.length === 0) {
    activeSources = await TrackedSource.find({ nicheId: niche._id, isActive: true }).lean()
  }
  const rssSources = activeSources.filter(s => s.handles?.rssUrl).slice(0, 8)
  const domainSources = activeSources.filter(s => s.handles?.domain)

  const tasks = [
    ...rssSources.map(src => fetchDirectRss(src)),
    fetchScopedGoogleHeadlines(domainSources, niche)
  ]

  const settled = await Promise.allSettled(tasks)
  const raw = settled
    .filter(r => r.status === 'fulfilled')
    .flatMap(r => r.value)
    .filter(item => item.title && item.url)

  const allScored = raw.map(item => ({
    ...item,
    ...scoreConflict(item.title, item.snippet)
  }))

  const scored = niche.strictConflictFilter
    ? allScored.filter(item => item.hasConflict)
    : allScored

  scored.sort((a, b) => {
    if (niche.strictConflictFilter && b.conflictScore !== a.conflictScore) {
      return b.conflictScore - a.conflictScore
    }
    return new Date(b.publishedAt) - new Date(a.publishedAt)
  })

  const seenUrls = new Set()
  const seenTitles = new Set()
  const perSourceCount = new Map()
  const curated = []

  for (const item of scored) {
    const cleanUrl = item.url.split('?')[0].toLowerCase()
    const titleKey = normalizeTitleKey(item.title)
    if (seenUrls.has(cleanUrl) || (titleKey && seenTitles.has(titleKey))) continue

    const srcCount = perSourceCount.get(item.sourceName) || 0
    if (srcCount >= 4) continue

    seenUrls.add(cleanUrl)
    if (titleKey) seenTitles.add(titleKey)
    perSourceCount.set(item.sourceName, srcCount + 1)
    curated.push(item)

    if (curated.length >= limit) break
  }

  const result = {
    nicheId: niche._id,
    nicheName: niche.name,
    headlines: curated,
    sourcesChecked: rssSources.length + domainSources.length,
    fetchedAt: new Date().toISOString()
  }

  cacheByNiche.set(cacheKey, {
    data: result,
    expiresAt: Date.now() + CACHE_TTL_MS
  })

  return { ...result, fromCache: false }
}

module.exports = { getSuggestedHeadlines, invalidateHeadlineCache }
