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

const fetchViaRssHub = async ({ rsshubUrl, topic, handles, sourceLookup }) => {
  const keywords = extractKeywords(topic)
  const base = rsshubUrl.replace(/\/$/, '')
  const targetHandles = handles.slice(0, 8)

  const settled = await Promise.allSettled(
    targetHandles.map(async ({ handle, isCustom }) => {
      const feed = await parser.parseURL(`${base}/twitter/user/${encodeURIComponent(handle)}`)
      const src = sourceLookup.get(handle.toLowerCase())
      return (feed.items || [])
        .filter(item => matchesAny(`${item.title || ''} ${item.contentSnippet || ''}`, keywords))
        .slice(0, 6)
        .map(item => normalizeItem({
          platform: 'x',
          id: item.guid || item.link,
          sourceName: src ? src.name : `@${handle}`,
          authorHandle: `@${handle}`,
          title: item.title || '',
          text: item.contentSnippet || item.title || '',
          url: item.link || `https://x.com/${handle}`,
          publishedAt: item.pubDate || item.isoDate || new Date(),
          matchedFrom: isCustom ? 'custom_handle' : 'curated',
          sourceWeight: isCustom ? 1.3 : (src?.weight || 1.1)
        }))
    })
  )

  const items = settled.filter(r => r.status === 'fulfilled').flatMap(r => r.value)
  return {
    platform: 'x',
    ok: items.length > 0 || settled.some(r => r.status === 'fulfilled'),
    items,
    note: items.length === 0 ? 'RSSHub reached but no recent matching X posts were returned.' : ''
  }
}

const parseTwitterCookies = (raw = '') => {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return []

  const normalizeCookieStr = (str) => {
    const clean = String(str || '').trim()
    if (!clean) return ''
    if (/domain=/i.test(clean)) return clean
    return `${clean}; Domain=.x.com; Path=/; Secure`
  }

  // Format 1: JSON array of cookie strings or cookie objects
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed)
    return parsed
      .map(item => {
        if (typeof item === 'string') return normalizeCookieStr(item)
        if (item && item.name && item.value) {
          return `${item.name}=${item.value}; Domain=${item.domain || '.x.com'}; Path=${item.path || '/'}; Secure`
        }
        return ''
      })
      .filter(Boolean)
  }

  // Format 2: Raw semicolon-separated "auth_token=...; ct0=...; twid=..." string
  return trimmed
    .split(';')
    .map(part => part.trim())
    .filter(part => part.includes('='))
    .map(normalizeCookieStr)
}

const fetchXTwitter = async ({ topic, sources = [], customHandles = [] }) => {
  const sourceLookup = new Map()
  const activeXHandles = []

  sources
    .filter(s => s.isActive && s.handles && s.handles.x)
    .forEach(s => {
      const clean = s.handles.x.replace(/^@+/, '')
      sourceLookup.set(clean.toLowerCase(), s)
      activeXHandles.push({ handle: clean, isCustom: false })
    })

  const customList = customHandles
    .map(h => String(h).trim().replace(/^@+/, ''))
    .filter(Boolean)
    .map(handle => ({ handle, isCustom: true }))

  const combinedHandles = [...customList, ...activeXHandles]

  // Mode 1: Direct cookie-authenticated scraper if TWITTER_COOKIES & package are configured
  if (process.env.TWITTER_COOKIES) {
    try {
      const mod = await import('@the-convocation/twitter-scraper')
      const Scraper = mod.Scraper || mod.default?.Scraper
      const SearchMode = mod.SearchMode || mod.default?.SearchMode
      if (Scraper) {
        const scraper = new Scraper()
        const cookies = parseTwitterCookies(process.env.TWITTER_COOKIES)
        await scraper.setCookies(cookies)

        const fromClause = combinedHandles.slice(0, 8).map(h => `from:${h.handle}`).join(' OR ')
        const query = fromClause ? `(${topic}) (${fromClause})` : topic
        const items = []
        const mode = SearchMode ? SearchMode.Latest : 1

        for await (const tweet of scraper.searchTweets(query, 20, mode)) {
          const handle = tweet.username || ''
          const src = sourceLookup.get(handle.toLowerCase())
          const isCustom = customList.some(c => c.handle.toLowerCase() === handle.toLowerCase())
          items.push(normalizeItem({
            platform: 'x',
            id: tweet.id,
            sourceName: src ? src.name : (tweet.name || `@${handle}`),
            authorHandle: handle ? `@${handle}` : '',
            title: '',
            text: tweet.text || '',
            thumbnailUrl: tweet.photos?.[0]?.url || '',
            url: tweet.permanentUrl || (handle && tweet.id ? `https://x.com/${handle}/status/${tweet.id}` : ''),
            publishedAt: tweet.timeParsed || new Date(),
            metrics: {
              likes: tweet.likes || 0,
              comments: tweet.replies || 0,
              reposts: tweet.retweets || 0,
              views: tweet.views || 0
            },
            matchedFrom: isCustom ? 'custom_handle' : (src ? 'curated' : 'topic_search'),
            sourceWeight: isCustom ? 1.35 : (src?.weight || 1.1)
          }))
        }

        return { platform: 'x', ok: true, items, note: '' }
      }
    } catch (err) {
      return {
        platform: 'x',
        ok: false,
        items: [],
        error: err.message,
        note: 'X scraper failed (check TWITTER_COOKIES or install @the-convocation/twitter-scraper).'
      }
    }
  }

  // Mode 2: RSSHub fallback if RSSHUB_URL is configured
  if (process.env.RSSHUB_URL && process.env.RSSHUB_ENABLED === 'true') {
    try {
      return await fetchViaRssHub({
        rsshubUrl: process.env.RSSHUB_URL,
        topic,
        handles: combinedHandles,
        sourceLookup
      })
    } catch (err) {
      return {
        platform: 'x',
        ok: false,
        items: [],
        error: err.message,
        note: 'RSSHub X feed unreachable.'
      }
    }
  }

  return {
    platform: 'x',
    ok: false,
    items: [],
    note: 'Optional: Add TWITTER_COOKIES in backend/.env (or enable RSSHub) to pull live X/Twitter posts.'
  }
}

module.exports = { fetchXTwitter }
