const Parser = require('rss-parser')
const crypto = require('crypto')
const TrackedSource = require('../models/trackedSourceModel')
const { upsertDefaultSources } = require('../seeds/seedSources')
const { stripHtml, safeDate } = require('../utils/normalizeItem')
const { scoreConflict } = require('../utils/conflictScorer')

const parser = new Parser({
  timeout: 7000,
  headers: {
    'User-Agent': 'Mozilla/5.0 (compatible; SocialAI-HipHopDesk/1.0)'
  }
})

const CACHE_TTL_MS = 15 * 60 * 1000
let cachedFeed = null
let cacheExpiresAt = 0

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

const fetchScopedGoogleHeadlines = async (domainSources) => {
  if (!domainSources.length) return []
  const domainMap = new Map()
  domainSources.forEach(s => domainMap.set(s.handles.domain.toLowerCase(), s))

  const pureDomains = [...domainMap.keys()].filter(d => PURE_HIPHOP_DOMAINS.has(d)).slice(0, 12)
  const broadDomains = [...domainMap.keys()].filter(d => !PURE_HIPHOP_DOMAINS.has(d)).slice(0, 8)

  const queries = []
  for (let i = 0; i < pureDomains.length; i += 6) {
    const group = pureDomains.slice(i, i + 6)
    queries.push(`(${group.map(d => `site:${d}`).join(' OR ')}) ${CONFLICT_QUERY_TERMS} when:7d`)
  }
  if (broadDomains.length > 0) {
    queries.push(`(${broadDomains.map(d => `site:${d}`).join(' OR ')}) ("hip hop" OR hip-hop OR rap OR rapper) ${CONFLICT_QUERY_TERMS} when:7d`)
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
          sourceName: matched ? matched.name : (sourceLabel || trailingOutlet || 'Hip-Hop News'),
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

const getSuggestedHeadlines = async ({ forceRefresh = false, limit = 24 } = {}) => {
  if (!forceRefresh && cachedFeed && Date.now() < cacheExpiresAt) {
    return { ...cachedFeed, fromCache: true }
  }

  const count = await TrackedSource.countDocuments()
  if (count === 0) {
    await upsertDefaultSources()
  }

  const activeSources = await TrackedSource.find({ isActive: true }).lean()
  const rssSources = activeSources.filter(s => s.handles?.rssUrl).slice(0, 8)
  const domainSources = activeSources.filter(s => s.handles?.domain)

  const tasks = [
    ...rssSources.map(src => fetchDirectRss(src)),
    fetchScopedGoogleHeadlines(domainSources)
  ]

  const settled = await Promise.allSettled(tasks)
  const raw = settled
    .filter(r => r.status === 'fulfilled')
    .flatMap(r => r.value)
    .filter(item => item.title && item.url)

  // Score every headline and strictly keep ONLY negative/conflict stories (remove all good PR / neutral items)
  const scored = raw
    .map(item => ({
      ...item,
      ...scoreConflict(item.title, item.snippet)
    }))
    .filter(item => item.hasConflict)

  scored.sort((a, b) => {
    if (b.conflictScore !== a.conflictScore) return b.conflictScore - a.conflictScore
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
    headlines: curated,
    sourcesChecked: rssSources.length + domainSources.length,
    fetchedAt: new Date().toISOString()
  }

  cachedFeed = result
  cacheExpiresAt = Date.now() + CACHE_TTL_MS

  return { ...result, fromCache: false }
}

module.exports = { getSuggestedHeadlines }
