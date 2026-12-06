const Parser = require('rss-parser')
const { normalizeItem } = require('../utils/normalizeItem')

const parser = new Parser({
  timeout: 8000,
  headers: {
    'User-Agent': 'Mozilla/5.0 (compatible; SocialAI-HipHopDesk/1.0)'
  }
})

const extractKeywords = (topic) =>
  String(topic || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 3 && !['the', 'and', 'for', 'with', 'about', 'from', 'that', 'this', 'what', 'said', 'went'].includes(w))

const matchesTopic = (text, keywords) => {
  if (!keywords.length) return true
  const lower = String(text || '').toLowerCase()
  const hits = keywords.filter(k => lower.includes(k)).length
  return hits >= Math.min(2, keywords.length)
}

const buildGoogleNewsUrl = (q) =>
  `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`

const fetchRssNews = async ({ topic, sources = [], limit = 20 }) => {
  const activeDomainSources = sources.filter(s => s.isActive && s.handles && s.handles.domain)
  const domainMap = new Map()
  activeDomainSources.forEach(s => {
    domainMap.set(s.handles.domain.toLowerCase(), s)
  })

  const domains = [...domainMap.keys()].slice(0, 16)
  const chunks = []
  for (let i = 0; i < domains.length; i += 8) {
    chunks.push(domains.slice(i, i + 8))
  }

  const queries = chunks.map(group => {
    const siteFilter = group.map(d => `site:${d}`).join(' OR ')
    return `${topic} (${siteFilter})`
  })

  // Also include a general hip-hop news search so breaking stories aren't missed
  queries.push(`${topic} hip hop OR rap`)

  const feedPromises = queries.map(async (q, idx) => {
    const feed = await parser.parseURL(buildGoogleNewsUrl(q))
    const isScoped = idx < chunks.length
    return (feed.items || []).slice(0, isScoped ? 12 : 10).map(item => {
      const sourceLabel = item.source && typeof item.source === 'object'
        ? (item.source._ || '')
        : (item.source || '')
      const sourceUrl = item.source && typeof item.source === 'object' ? (item.source.$?.url || '') : ''
      const matchedSource = [...domainMap.values()].find(s =>
        sourceUrl.toLowerCase().includes(s.handles.domain.toLowerCase()) ||
        sourceLabel.toLowerCase().includes(s.name.toLowerCase())
      )

      return normalizeItem({
        platform: 'news',
        id: item.guid || item.link,
        sourceName: matchedSource ? matchedSource.name : (sourceLabel || 'Hip-Hop News'),
        authorHandle: matchedSource?.handles?.domain || sourceLabel || 'Google News',
        title: item.title || '',
        text: item.contentSnippet || item.content || item.title || '',
        url: item.link || '',
        publishedAt: item.pubDate || item.isoDate || new Date(),
        matchedFrom: matchedSource ? 'curated' : 'topic_search',
        sourceWeight: matchedSource ? matchedSource.weight : 0.95
      })
    })
  })

  // Direct RSS feeds from top active hip-hop publications (fast check)
  const keywords = extractKeywords(topic)
  const rssSources = sources.filter(s => s.isActive && s.handles && s.handles.rssUrl).slice(0, 6)
  const directRssPromises = rssSources.map(async (src) => {
    const feed = await parser.parseURL(src.handles.rssUrl)
    return (feed.items || [])
      .filter(item => matchesTopic(`${item.title || ''} ${item.contentSnippet || ''}`, keywords))
      .slice(0, 5)
      .map(item => normalizeItem({
        platform: 'news',
        id: item.guid || item.link,
        sourceName: src.name,
        authorHandle: src.handles.domain || src.name,
        title: item.title || '',
        text: item.contentSnippet || item.title || '',
        thumbnailUrl: item.enclosure?.url || '',
        url: item.link || '',
        publishedAt: item.pubDate || item.isoDate || new Date(),
        matchedFrom: 'curated',
        sourceWeight: (src.weight || 1) + 0.1
      }))
  })

  const settled = await Promise.allSettled([...feedPromises, ...directRssPromises])
  const items = settled
    .filter(r => r.status === 'fulfilled')
    .flatMap(r => r.value)

  return {
    platform: 'news',
    ok: items.length > 0 || settled.some(r => r.status === 'fulfilled'),
    items: items.slice(0, limit * 2),
    note: items.length === 0 ? 'No matching news articles found for this topic.' : ''
  }
}

module.exports = { fetchRssNews }
