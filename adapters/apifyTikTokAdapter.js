const TrackedSource = require('../models/trackedSourceModel')
const { isApifyConfigured, getActorId, runActorSync } = require('../utils/apifyClient')
const { normalizeItem, computeOutlierRatio } = require('../utils/normalizeItem')

const MAX_HANDLES_PER_RUN = 6
const RESULTS_PER_HANDLE = 6

const cleanHandle = (h = '') =>
  String(h || '')
    .trim()
    .replace(/^https?:\/\/(www\.)?tiktok\.com\/@?/i, '')
    .replace(/^@+/, '')
    .split(/[/?#]/)[0]
    .trim()

const mapRawTikTokPost = (raw, { matchedSource, matchedFrom, creatorAvgViews = 0 }) => {
  const authorMeta = raw.authorMeta || raw.author || {}
  const videoMeta = raw.videoMeta || raw.video || {}
  const handle = cleanHandle(authorMeta.name || authorMeta.uniqueId || matchedSource?.handles?.tiktok || '')
  const caption = String(raw.text || raw.desc || '').trim()
  const title = caption
    ? caption.split(/\r?\n/).find(Boolean).slice(0, 140)
    : `${handle ? `@${handle}` : 'TikTok'} Video`

  const id = String(raw.id || raw.awemeId || '')
  const url = raw.webVideoUrl || raw.url || (handle && id ? `https://www.tiktok.com/@${handle}/video/${id}` : '')
  const views = Number(raw.playCount || raw.stats?.playCount || raw.views || 0)
  const likes = Number(raw.diggCount || raw.stats?.diggCount || raw.likes || 0)
  const comments = Number(raw.commentCount || raw.stats?.commentCount || raw.comments || 0)
  const reposts = Number(raw.shareCount || raw.stats?.shareCount || raw.shares || 0)

  const publishedAt = raw.createTimeISO
    || (raw.createTime ? new Date(Number(raw.createTime) * 1000) : new Date())

  const weight = matchedSource
    ? (Number(matchedSource.weight) || 1) + 0.1
    : (matchedFrom === 'custom_handle' ? 1.25 : 1.0)

  return normalizeItem({
    platform: 'tiktok',
    id: id || url,
    sourceName: matchedSource ? matchedSource.name : (authorMeta.nickName || authorMeta.nickname || (handle ? `@${handle}` : 'TikTok')),
    authorHandle: handle ? `@${handle}` : '',
    title,
    text: caption,
    thumbnailUrl: videoMeta.coverUrl || videoMeta.originalCoverUrl || raw.covers?.[0] || '',
    url,
    publishedAt,
    metrics: { views, likes, comments, reposts },
    mediaType: 'video',
    mediaUrl: videoMeta.downloadAddr || raw.mediaUrls?.[0] || '',
    durationSec: Number(videoMeta.duration || raw.duration || 0),
    transcript: raw.transcript || raw.subtitles || '',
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

const applyOutlierMetrics = async (rawPosts, sourceByHandle) => {
  const byHandle = new Map()
  for (const post of rawPosts) {
    const h = cleanHandle(post.authorMeta?.name || post.author?.uniqueId || '').toLowerCase()
    if (!h) continue
    if (!byHandle.has(h)) byHandle.set(h, [])
    byHandle.get(h).push(post)
  }

  const avgByHandle = new Map()
  const baselineUpdates = []

  for (const [handle, posts] of byHandle.entries()) {
    const viewVals = posts
      .map(p => Number(p.playCount || p.stats?.playCount || 0))
      .filter(v => v > 0)

    const source = sourceByHandle.get(handle)
    const storedAvg = Number(source?.baselineMetrics?.avgViews || 0)
    const computedAvg = viewVals.length > 0
      ? viewVals.reduce((sum, v) => sum + v, 0) / viewVals.length
      : storedAvg

    const finalAvg = viewVals.length >= 2 ? computedAvg : (storedAvg || computedAvg)
    avgByHandle.set(handle, finalAvg)

    if (source?._id && finalAvg > 0) {
      const followers = Number(posts[0]?.authorMeta?.fans || posts[0]?.authorStats?.followerCount || 0)
      baselineUpdates.push({ sourceId: source._id, avgViews: finalAvg, followerCount: followers })
    }
  }

  await persistBaselines(baselineUpdates)
  return avgByHandle
}

const mapHoursToTikTokDatePosted = (hours = 0) => {
  const h = Number(hours) || 0
  if (h <= 0) return '0'
  if (h <= 24) return '1'
  if (h <= 168) return '2'
  if (h <= 720) return '3'
  return '0'
}

const fetchTikTok = async ({
  topic = '',
  sources = [],
  customHandles = [],
  limit = 20,
  timeWindowHours = 0
} = {}) => {
  if (!isApifyConfigured()) {
    return {
      platform: 'tiktok',
      ok: false,
      items: [],
      error: 'APIFY_API_TOKEN is not configured',
      note: 'Set APIFY_API_TOKEN in backend/.env to crawl TikTok via Apify.'
    }
  }

  const cleanCustom = customHandles.map(cleanHandle).filter(Boolean)
  const ttSources = sources
    .filter(s => s.isActive !== false && s.handles && cleanHandle(s.handles.tiktok))
    .sort((a, b) => (Number(b.weight) || 1) - (Number(a.weight) || 1))

  const sourceByHandle = new Map()
  for (const s of ttSources) {
    sourceByHandle.set(cleanHandle(s.handles.tiktok).toLowerCase(), s)
  }

  const profiles = []
  const seen = new Set()

  for (const h of cleanCustom) {
    const key = h.toLowerCase()
    if (!seen.has(key) && profiles.length < MAX_HANDLES_PER_RUN) {
      seen.add(key)
      profiles.push(h)
    }
  }

  const inNiche = ttSources.filter(s => !s.isCrossNiche)
  const crossNiche = ttSources.filter(s => s.isCrossNiche)
  const orderedSources = [...inNiche.slice(0, 4), ...crossNiche.slice(0, 2), ...inNiche.slice(4)]

  for (const s of orderedSources) {
    const h = cleanHandle(s.handles.tiktok)
    const key = h.toLowerCase()
    if (h && !seen.has(key) && profiles.length < MAX_HANDLES_PER_RUN) {
      seen.add(key)
      profiles.push(h)
    }
  }

  const actorInput = {
    resultsPerPage: RESULTS_PER_HANDLE,
    shouldDownloadVideos: false,
    shouldDownloadCovers: false
  }

  if (profiles.length > 0) {
    actorInput.profiles = profiles
    actorInput.profileSorting = 'latest'
    const h = Number(timeWindowHours) || 0
    if (h > 0) {
      const days = Math.max(1, Math.ceil(h / 24))
      actorInput.oldestPostDateUnified = `${days} day${days === 1 ? '' : 's'}`
    }
  }
  if (topic && String(topic).trim()) {
    actorInput.searchQueries = [String(topic).trim()]
    if (Number(timeWindowHours) > 0) {
      actorInput.searchSection = '/video'
      actorInput.searchDatePosted = mapHoursToTikTokDatePosted(timeWindowHours)
    }
  }

  if (!actorInput.profiles && !actorInput.searchQueries) {
    return {
      platform: 'tiktok',
      ok: true,
      items: [],
      note: 'No TikTok handles or topic query provided.'
    }
  }

  const actorId = getActorId('tiktok')
  const maxItems = Math.max(12, (profiles.length + (actorInput.searchQueries ? 1 : 0)) * RESULTS_PER_HANDLE)
  const rawPosts = await runActorSync(actorId, actorInput, { timeoutSecs: 38, maxItems })

  const avgByHandle = await applyOutlierMetrics(rawPosts, sourceByHandle)
  const customSet = new Set(cleanCustom.map(h => h.toLowerCase()))

  const items = rawPosts
    .filter(p => p && (p.id || p.webVideoUrl || p.text))
    .map(post => {
      const h = cleanHandle(post.authorMeta?.name || post.author?.uniqueId || '').toLowerCase()
      const matchedSource = sourceByHandle.get(h) || null
      const matchedFrom = customSet.has(h)
        ? 'custom_handle'
        : (matchedSource ? 'curated' : 'topic_search')
      const creatorAvgViews = avgByHandle.get(h) || 0
      return mapRawTikTokPost(post, { matchedSource, matchedFrom, creatorAvgViews })
    })
    .slice(0, limit)

  return {
    platform: 'tiktok',
    ok: true,
    items,
    note: items.length === 0
      ? `Apify (${actorId}) returned 0 TikTok videos.`
      : `Crawled ${profiles.length} TikTok handle(s)${actorInput.searchQueries ? ' + topic search' : ''} via Apify.`
  }
}

const fetchTikTokUrl = async (url) => {
  if (!isApifyConfigured()) {
    throw new Error('APIFY_API_TOKEN is not configured')
  }
  const actorId = getActorId('tiktok')
  const rawPosts = await runActorSync(
    actorId,
    {
      postURLs: [url],
      resultsPerPage: 1,
      shouldDownloadVideos: false,
      shouldDownloadCovers: false
    },
    { timeoutSecs: 30, maxItems: 1 }
  )
  const first = rawPosts[0]
  if (!first) return null
  return mapRawTikTokPost(first, { matchedSource: null, matchedFrom: 'manual', creatorAvgViews: 0 })
}

module.exports = {
  fetchTikTok,
  fetchTikTokUrl,
  mapRawTikTokPost
}
