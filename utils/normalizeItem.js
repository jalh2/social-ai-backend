const crypto = require('crypto')

const stripHtml = (input = '') =>
  String(input)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim()

const safeDate = (value) => {
  if (!value) return new Date()
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? new Date() : d
}

const makeShortId = (raw) => {
  const str = String(raw || '').trim()
  if (str && str.length <= 64 && /^[a-zA-Z0-9_-]+$/.test(str)) return str
  return crypto.createHash('sha1').update(str || String(Date.now())).digest('hex').slice(0, 16)
}

const normalizeItem = ({
  platform,
  id,
  sourceName = '',
  authorHandle = '',
  title = '',
  text = '',
  thumbnailUrl = '',
  url = '',
  publishedAt,
  metrics = {},
  matchedFrom = 'curated',
  sourceWeight = 1,
  isManual = false
}) => {
  const cleanPlatform = String(platform || 'news').toLowerCase()
  const itemId = makeShortId(id || url || title)

  return {
    uid: `${cleanPlatform}:${itemId}`,
    platform: cleanPlatform,
    sourceName: String(sourceName || authorHandle || 'Unknown Source').trim(),
    authorHandle: String(authorHandle || '').trim(),
    title: stripHtml(title).slice(0, 260),
    text: stripHtml(text).slice(0, 1200),
    thumbnailUrl: String(thumbnailUrl || '').trim(),
    url: String(url || '').trim(),
    publishedAt: safeDate(publishedAt),
    metrics: {
      views: Number(metrics.views) || 0,
      likes: Number(metrics.likes) || 0,
      comments: Number(metrics.comments) || 0,
      reposts: Number(metrics.reposts) || 0
    },
    matchedFrom,
    sourceWeight: Number(sourceWeight) || 1,
    relevanceScore: 0,
    selectedForScript: Boolean(isManual),
    excluded: false,
    isManual: Boolean(isManual)
  }
}

module.exports = { normalizeItem, stripHtml, safeDate }
