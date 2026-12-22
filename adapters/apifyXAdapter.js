const TrackedSource = require('../models/trackedSourceModel')
const { isApifyConfigured, getActorId, runActorSync } = require('../utils/apifyClient')
const { normalizeItem, computeOutlierRatio } = require('../utils/normalizeItem')

const MAX_HANDLES_PER_RUN = 6
const MAX_TWEETS_PER_RUN = 24

const cleanHandle = (h = '') =>
  String(h || '')
    .trim()
    .replace(/^https?:\/\/(www\.)?(x|twitter)\.com\//i, '')
    .replace(/^@+/, '')
    .split(/[/?#]/)[0]
    .trim()

const extractMediaFromTweet = (raw = {}) => {
  const mediaList = raw.extendedEntities?.media || raw.entities?.media || raw.media || []
  const first = Array.isArray(mediaList) ? mediaList[0] : null
  if (!first) return { mediaType: 'article', thumbnailUrl: '', mediaUrl: '', durationSec: 0 }

  if (typeof first === 'string') {
    return { mediaType: 'image', thumbnailUrl: first, mediaUrl: first, durationSec: 0 }
  }

  const type = String(first.type || '').toLowerCase()
  const thumb = first.media_url_https || first.thumbnail || first.url || ''
  if (type === 'video' || type === 'animated_gif') {
    const variants = Array.isArray(first.video_info?.variants) ? first.video_info.variants : []
    const mp4 = variants
      .filter(v => v.content_type === 'video/mp4' && v.url)
      .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0))[0]
    const durationSec = Math.round((Number(first.video_info?.duration_millis) || 0) / 1000)
    return {
      mediaType: 'video',
      thumbnailUrl: thumb,
      mediaUrl: mp4?.url || thumb,
      durationSec
    }
  }

  return {
    mediaType: mediaList.length > 1 ? 'carousel' : 'image',
    thumbnailUrl: thumb,
    mediaUrl: thumb,
    durationSec: 0
  }
}

const mapRawTweet = (raw, { matchedSource, matchedFrom, creatorAvgViews = 0 }) => {
  const author = raw.author || {}
  const handle = cleanHandle(author.userName || author.screen_name || raw.username || matchedSource?.handles?.x || '')
  const text = String(raw.text || raw.fullText || '').trim()
  const title = text
    ? text.split(/\r?\n/).find(Boolean).slice(0, 140)
    : `${handle ? `@${handle}` : 'X'} Post`

  const id = String(raw.id || raw.id_str || '')
  const url = raw.url || raw.twitterUrl || (handle && id ? `https://x.com/${handle}/status/${id}` : '')
  const views = Number(raw.viewCount || raw.views || 0)
  const likes = Number(raw.likeCount || raw.favorite_count || raw.likes || 0)
  const comments = Number(raw.replyCount || raw.reply_count || raw.replies || 0)
  const reposts = Number(raw.retweetCount || raw.retweet_count || raw.retweets || 0) + Number(raw.quoteCount || 0)

  const { mediaType, thumbnailUrl, mediaUrl, durationSec } = extractMediaFromTweet(raw)

  const weight = matchedSource
    ? (Number(matchedSource.weight) || 1) + 0.1
    : (matchedFrom === 'custom_handle' ? 1.25 : 1.0)

  return normalizeItem({
    platform: 'x',
    id: id || url,
    sourceName: matchedSource ? matchedSource.name : (author.name || (handle ? `@${handle}` : 'X')),
    authorHandle: handle ? `@${handle}` : '',
    title,
    text,
    thumbnailUrl,
    url,
    publishedAt: raw.createdAt || raw.timestamp,
    metrics: { views, likes, comments, reposts },
    mediaType,
    mediaUrl,
    durationSec,
    creatorAvgViews,
    outlierRatio: computeOutlierRatio(views, creatorAvgViews),
    matchedFrom,
    sourceWeight: weight
  })
}

const persistBaselines = async (updates) => {
  if (!updates.length || !TrackedSource?.db || TrackedSource.db.readyState !== 1) return
  await Promise.allSettled(
    updates.map(({ sourceId, avgViews, followerCount }) => {
      const $set = { 'baselineMetrics.lastScrapedAt': new Date() }
      if (avgViews > 0) $set['baselineMetrics.avgViews'] = Math.round(avgViews)
      if (followerCount > 0) $set['baselineMetrics.followerCount'] = Math.round(followerCount)
      return TrackedSource.updateOne({ _id: sourceId }, { $set })
    })
  )
}

const applyOutlierMetrics = async (rawTweets, sourceByHandle) => {
  const byHandle = new Map()
  for (const t of rawTweets) {
    const h = cleanHandle(t.author?.userName || t.username || '').toLowerCase()
    if (!h) continue
    if (!byHandle.has(h)) byHandle.set(h, [])
    byHandle.get(h).push(t)
  }

  const avgByHandle = new Map()
  const baselineUpdates = []

  for (const [handle, tweets] of byHandle.entries()) {
    const viewVals = tweets.map(t => Number(t.viewCount || t.views || 0)).filter(v => v > 0)
    const source = sourceByHandle.get(handle)
    const storedAvg = Number(source?.baselineMetrics?.avgViews || 0)
    const computedAvg = viewVals.length > 0
      ? viewVals.reduce((sum, v) => sum + v, 0) / viewVals.length
      : storedAvg

    const finalAvg = viewVals.length >= 2 ? computedAvg : (storedAvg || computedAvg)
    avgByHandle.set(handle, finalAvg)

    if (source?._id && finalAvg > 0) {
      const followers = Number(tweets[0]?.author?.followers || 0)
      baselineUpdates.push({ sourceId: source._id, avgViews: finalAvg, followerCount: followers })
    }
  }

  await persistBaselines(baselineUpdates)
  return avgByHandle
}

const formatSinceDate = (hours = 0) => {
  const h = Number(hours) || 0
  if (h <= 0) return ''
  const d = new Date(Date.now() - h * 60 * 60 * 1000)
  return d.toISOString().slice(0, 10)
}

const fetchX = async ({
  topic = '',
  sources = [],
  customHandles = [],
  limit = 20,
  timeWindowHours = 0,
  includeUnfilteredHandles = false
} = {}) => {
  if (!isApifyConfigured()) {
    return {
      platform: 'x',
      ok: false,
      items: [],
      error: 'APIFY_API_TOKEN is not configured',
      note: 'Set APIFY_API_TOKEN in backend/.env to crawl X/Twitter via Apify.'
    }
  }

  const cleanCustom = customHandles.map(cleanHandle).filter(Boolean)
  const xSources = sources
    .filter(s => s.isActive !== false && s.handles && cleanHandle(s.handles.x))
    .sort((a, b) => (Number(b.weight) || 1) - (Number(a.weight) || 1))

  const sourceByHandle = new Map()
  for (const s of xSources) {
    sourceByHandle.set(cleanHandle(s.handles.x).toLowerCase(), s)
  }

  const handles = []
  const seen = new Set()
  for (const h of cleanCustom) {
    const key = h.toLowerCase()
    if (!seen.has(key) && handles.length < MAX_HANDLES_PER_RUN) {
      seen.add(key)
      handles.push(h)
    }
  }
  for (const s of xSources) {
    const h = cleanHandle(s.handles.x)
    const key = h.toLowerCase()
    if (h && !seen.has(key) && handles.length < MAX_HANDLES_PER_RUN) {
      seen.add(key)
      handles.push(h)
    }
  }

  const sinceDate = formatSinceDate(timeWindowHours)
  const sinceSuffix = sinceDate ? ` since:${sinceDate}` : ''

  const searchTerms = []
  const cleanTopic = String(topic || '').trim()
  if (cleanTopic) {
    searchTerms.push(`${cleanTopic}${sinceSuffix}`)
  }
  if (handles.length > 0) {
    const fromClause = handles.slice(0, 5).map(h => `from:${h}`).join(' OR ')
    if (cleanTopic && !includeUnfilteredHandles) {
      searchTerms.push(`(${fromClause}) ${cleanTopic}${sinceSuffix}`)
    } else {
      searchTerms.push(`(${fromClause})${sinceSuffix}`)
    }
  }

  if (searchTerms.length === 0) {
    return {
      platform: 'x',
      ok: true,
      items: [],
      note: 'No X/Twitter handles or topic query provided.'
    }
  }

  const actorId = getActorId('x')
  const rawTweets = await runActorSync(
    actorId,
    {
      searchTerms,
      maxItems: Math.min(MAX_TWEETS_PER_RUN, limit + 4),
      sort: 'Top',
      tweetLanguage: 'en'
    },
    { timeoutSecs: 38, maxItems: Math.min(MAX_TWEETS_PER_RUN, limit + 4) }
  )

  const avgByHandle = await applyOutlierMetrics(rawTweets, sourceByHandle)
  const customSet = new Set(cleanCustom.map(h => h.toLowerCase()))

  const items = rawTweets
    .filter(t => t && (t.id || t.text || t.fullText))
    .map(tweet => {
      const h = cleanHandle(tweet.author?.userName || tweet.username || '').toLowerCase()
      const matchedSource = sourceByHandle.get(h) || null
      const matchedFrom = customSet.has(h)
        ? 'custom_handle'
        : (matchedSource ? 'curated' : 'topic_search')
      const creatorAvgViews = avgByHandle.get(h) || 0
      return mapRawTweet(tweet, { matchedSource, matchedFrom, creatorAvgViews })
    })
    .slice(0, limit)

  return {
    platform: 'x',
    ok: true,
    items,
    note: items.length === 0
      ? `Apify (${actorId}) returned 0 X posts.`
      : `Crawled X via Apify (${searchTerms.length} query set(s)).`
  }
}

const fetchXUrl = async (url) => {
  if (!isApifyConfigured()) {
    throw new Error('APIFY_API_TOKEN is not configured')
  }
  const actorId = getActorId('x')
  const rawTweets = await runActorSync(
    actorId,
    {
      startUrls: [url],
      maxItems: 1
    },
    { timeoutSecs: 30, maxItems: 1 }
  )
  const first = rawTweets[0]
  if (!first) return null
  return mapRawTweet(first, { matchedSource: null, matchedFrom: 'manual', creatorAvgViews: 0 })
}

module.exports = {
  fetchX,
  fetchXUrl,
  mapRawTweet
}
