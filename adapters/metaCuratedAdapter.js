const Parser = require('rss-parser')
const { normalizeItem } = require('../utils/normalizeItem')

const parser = new Parser({ timeout: 6000 })

const extractKeywords = (topic) =>
  String(topic || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 3)

const matchesAny = (text, keywords) => {
  if (!keywords.length) return true
  const lower = String(text || '').toLowerCase()
  return keywords.some(k => lower.includes(k))
}

const fetchMetaPlatform = async ({ platform, topic, sources = [], customHandles = [] }) => {
  const rsshubUrl = process.env.RSSHUB_URL
  const enabled = process.env.RSSHUB_ENABLED === 'true'

  if (!rsshubUrl || !enabled) {
    return {
      platform,
      ok: false,
      items: [],
      note: `Optional: Start RSSHub (docker compose up -d) and set RSSHUB_ENABLED=true in backend/.env to pull curated ${platform} pages.`
    }
  }

  const base = rsshubUrl.replace(/\/$/, '')
  const keywords = extractKeywords(topic)
  const routePrefix = platform === 'instagram' ? '/instagram/user/' : '/facebook/page/'

  const targets = []
  customHandles
    .map(h => String(h).trim().replace(/^@+/, ''))
    .filter(Boolean)
    .forEach(handle => targets.push({ handle, source: null, isCustom: true }))

  sources
    .filter(s => s.isActive && s.handles && s.handles[platform])
    .slice(0, 8)
    .forEach(source => {
      targets.push({
        handle: source.handles[platform].replace(/^@+/, ''),
        source,
        isCustom: false
      })
    })

  const pageTasks = targets.slice(0, 10).map(async ({ handle, source, isCustom }) => {
    const feed = await parser.parseURL(`${base}${routePrefix}${encodeURIComponent(handle)}`)
    return (feed.items || [])
      .filter(item => matchesAny(`${item.title || ''} ${item.contentSnippet || ''}`, keywords))
      .slice(0, 5)
      .map(item => normalizeItem({
        platform,
        id: item.guid || item.link,
        sourceName: source ? source.name : `@${handle}`,
        authorHandle: `@${handle}`,
        title: item.title || '',
        text: item.contentSnippet || item.title || '',
        thumbnailUrl: item.enclosure?.url || '',
        url: item.link || '',
        publishedAt: item.pubDate || item.isoDate || new Date(),
        matchedFrom: isCustom ? 'custom_handle' : 'curated',
        sourceWeight: isCustom ? 1.3 : (source?.weight || 1.1)
      }))
  })

  if (platform === 'facebook' && topic) {
    pageTasks.unshift(
      (async () => {
        const feed = await parser.parseURL(`${base}/facebook/search/${encodeURIComponent(topic)}`)
        return (feed.items || []).slice(0, 10).map(item => normalizeItem({
          platform: 'facebook',
          id: item.guid || item.link,
          sourceName: item.creator || item.author || 'Facebook',
          authorHandle: item.creator || item.author || '',
          title: item.title || '',
          text: item.contentSnippet || item.title || '',
          thumbnailUrl: item.enclosure?.url || '',
          url: item.link || '',
          publishedAt: item.pubDate || item.isoDate || new Date(),
          matchedFrom: 'topic_search',
          sourceWeight: 1.05
        }))
      })()
    )
  }

  const settled = await Promise.allSettled(pageTasks)

  const items = settled.filter(r => r.status === 'fulfilled').flatMap(r => r.value)
  return {
    platform,
    ok: items.length > 0 || settled.some(r => r.status === 'fulfilled'),
    items,
    note: items.length === 0 ? `No recent matching ${platform} posts found via RSSHub.` : ''
  }
}

module.exports = { fetchMetaPlatform }
