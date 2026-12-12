const TrackedSource = require('../models/trackedSourceModel')
const { isApifyConfigured, getActorId, runActorSync } = require('../utils/apifyClient')
const { normalizeItem, computeOutlierRatio } = require('../utils/normalizeItem')

const MAX_HANDLES_PER_RUN = 6
const RESULTS_PER_HANDLE = 6

const cleanHandle = (h = '') =>
  String(h || '')
    .trim()
    .replace(/^https?:\/\/(www\.)?instagram\.com\//i, '')
    .replace(/^@+/, '')
    .split(/[/?#]/)[0]
    .trim()

const detectIgMediaType = (raw = {}) => {
  const type = String(raw.type || '').toLowerCase()
  const productType = String(raw.productType || '').toLowerCase()
  if (type === 'video' || productType === 'clips' || raw.videoUrl || raw.isVideo) return 'video'
  if (type === 'sidecar' || (Array.isArray(raw.childPosts) && raw.childPosts.length > 1)) return 'carousel'
  return 'image'
}

const mapRawInstagramPost = (raw, { matchedSource, matchedFrom, creatorAvgViews = 0 }) => {
  const handle = cleanHandle(raw.ownerUsername || raw.username || matchedSource?.handles?.instagram || '')
  const shortCode = raw.shortCode || raw.code || ''
  const url = raw.url || (shortCode ? `https://www.instagram.com/p/${shortCode}/` : '')
  const caption = String(raw.caption || raw.alt || '').trim()
  const firstLine = caption.split(/\r?\n/).find(Boolean) || ''
  const title = firstLine
    ? firstLine.slice(0, 140)
    : `${handle ? `@${handle}` : 'Instagram'} ${detectIgMediaType(raw) === 'video' ? 'Reel' : 'Post'}`

  const views = Number(raw.videoPlayCount || raw.videoViewCount || raw.playCount || raw.viewsCount || 0)
  const likes = Number(raw.likesCount || raw.likes || 0)
  const comments = Number(raw.commentsCount || raw.comments || 0)
  const mediaType = detectIgMediaType(raw)

  const weight = matchedSource
    ? (Number(matchedSource.weight) || 1) + 0.1
    : (matchedFrom === 'custom_handle' ? 1.25 : 1.0)

  return normalizeItem({
    platform: 'instagram',
    id: raw.id || shortCode || url,
    sourceName: matchedSource ? matchedSource.name : (raw.ownerFullName || (handle ? `@${handle}` : 'Instagram')),
    authorHandle: handle ? `@${handle}` : '',
    title,
    text: caption,
    thumbnailUrl: raw.displayUrl || raw.thumbnailUrl || raw.imageUrl || '',
    url,
    publishedAt: raw.timestamp || raw.takenAtTimestamp || raw.publishedAt,
    metrics: { views, likes, comments, reposts: Number(raw.sharesCount || 0) },
    mediaType,
    mediaUrl: raw.videoUrl || raw.displayUrl || '',
    durationSec: Number(raw.videoDuration || raw.duration || 0),
    transcript: raw.transcript || '',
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
    const h = cleanHandle(post.ownerUsername || post.username || '').toLowerCase()
    if (!h) continue
    if (!byHandle.has(h)) byHandle.set(h, [])
    byHandle.get(h).push(post)
  }

  const avgByHandle = new Map()
  const baselineUpdates = []

  for (const [handle, posts] of byHandle.entries()) {
    const viewVals = posts
      .map(p => Number(p.videoPlayCount || p.videoViewCount || p.playCount || 0))
      .filter(v => v > 0)

    const source = sourceByHandle.get(handle)
    const storedAvg = Number(source?.baselineMetrics?.avgViews || 0)
    const computedAvg = viewVals.length > 0
      ? viewVals.reduce((sum, v) => sum + v, 0) / viewVals.length
      : storedAvg

    const finalAvg = viewVals.length >= 2 ? computedAvg : (storedAvg || computedAvg)
    avgByHandle.set(handle, finalAvg)

    if (source?._id && finalAvg > 0) {
      const followers = Number(posts[0]?.ownerFollowersCount || posts[0]?.followersCount || 0)
      baselineUpdates.push({ sourceId: source._id, avgViews: finalAvg, followerCount: followers })
    }
  }

  await persistBaselines(baselineUpdates)
  return avgByHandle
}

const fetchInstagram = async ({ topic = '', sources = [], customHandles = [], limit = 20 } = {}) => {
  if (!isApifyConfigured()) {
    return {
      platform: 'instagram',
      ok: false,
      items: [],
      error: 'APIFY_API_TOKEN is not configured',
      note: 'Set APIFY_API_TOKEN in backend/.env to crawl Instagram via Apify.'
    }
  }

  const cleanCustom = customHandles.map(cleanHandle).filter(Boolean)
  const igSources = sources
    .filter(s => s.isActive !== false && s.handles && cleanHandle(s.handles.instagram))
    .sort((a, b) => (Number(b.weight) || 1) - (Number(a.weight) || 1))

  const sourceByHandle = new Map()
  for (const s of igSources) {
    sourceByHandle.set(cleanHandle(s.handles.instagram).toLowerCase(), s)
  }

  const handleQueue = []
  const seen = new Set()

  for (const h of cleanCustom) {
    const key = h.toLowerCase()
    if (!seen.has(key) && handleQueue.length < MAX_HANDLES_PER_RUN) {
      seen.add(key)
      handleQueue.push(h)
    }
  }

  // Mix in-niche + cross-niche inspiration sources
  const inNiche = igSources.filter(s => !s.isCrossNiche)
  const crossNiche = igSources.filter(s => s.isCrossNiche)
  const orderedSources = [...inNiche.slice(0, 4), ...crossNiche.slice(0, 2), ...inNiche.slice(4)]

  for (const s of orderedSources) {
    const h = cleanHandle(s.handles.instagram)
    const key = h.toLowerCase()
    if (h && !seen.has(key) && handleQueue.length < MAX_HANDLES_PER_RUN) {
      seen.add(key)
      handleQueue.push(h)
    }
  }

  const directUrls = handleQueue.map(h => `https://www.instagram.com/${h}/`)

  // If no handles at all, fall back to hashtag from topic
  if (directUrls.length === 0 && topic) {
    const tag = String(topic).toLowerCase().replace(/[^a-z0-9]/g, '')
    if (tag) directUrls.push(`https://www.instagram.com/explore/tags/${tag}/`)
  }

  if (directUrls.length === 0) {
    return {
      platform: 'instagram',
      ok: true,
      items: [],
      note: 'No Instagram handles configured for this niche.'
    }
  }

  const actorId = getActorId('instagram')
  const rawPosts = await runActorSync(
    actorId,
    {
      directUrls,
      resultsType: 'posts',
      resultsLimit: RESULTS_PER_HANDLE,
      addParentData: false
    },
    { timeoutSecs: 38, maxItems: directUrls.length * RESULTS_PER_HANDLE }
  )

  const avgByHandle = await applyOutlierMetrics(rawPosts, sourceByHandle)
  const customSet = new Set(cleanCustom.map(h => h.toLowerCase()))

  const items = rawPosts
    .filter(p => p && (p.shortCode || p.url || p.caption))
    .map(post => {
      const h = cleanHandle(post.ownerUsername || post.username || '').toLowerCase()
      const matchedSource = sourceByHandle.get(h) || null
      const matchedFrom = customSet.has(h)
        ? 'custom_handle'
        : (matchedSource ? 'curated' : 'topic_search')
      const creatorAvgViews = avgByHandle.get(h) || 0
      return mapRawInstagramPost(post, { matchedSource, matchedFrom, creatorAvgViews })
    })
    .slice(0, limit)

  return {
    platform: 'instagram',
    ok: true,
    items,
    note: items.length === 0
      ? `Apify (${actorId}) returned 0 Instagram posts for ${handleQueue.length} handle(s).`
      : `Crawled ${handleQueue.length} Instagram handle(s) via Apify.`
  }
}

const fetchInstagramUrl = async (url) => {
  if (!isApifyConfigured()) {
    throw new Error('APIFY_API_TOKEN is not configured')
  }
  const actorId = getActorId('instagram')
  const rawPosts = await runActorSync(
    actorId,
    {
      directUrls: [url],
      resultsType: 'details',
      resultsLimit: 1
    },
    { timeoutSecs: 30, maxItems: 1 }
  )
  const first = rawPosts[0]
  if (!first) return null
  return mapRawInstagramPost(first, { matchedSource: null, matchedFrom: 'manual', creatorAvgViews: 0 })
}

module.exports = {
  fetchInstagram,
  fetchInstagramUrl,
  mapRawInstagramPost
}
