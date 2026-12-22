const TrackedSource = require('../models/trackedSourceModel')
const { isApifyConfigured, getActorId, runActorSync } = require('../utils/apifyClient')
const { normalizeItem, computeOutlierRatio } = require('../utils/normalizeItem')

const MAX_PAGES_PER_RUN = 4
const RESULTS_PER_PAGE = 4

const cleanHandle = (h = '') =>
  String(h || '')
    .trim()
    .replace(/^https?:\/\/(www\.)?facebook\.com\//i, '')
    .replace(/^@+/, '')
    .split(/[/?#]/)[0]
    .trim()

const extractFbMedia = (raw = {}) => {
  const mediaList = Array.isArray(raw.media) ? raw.media : []
  const first = mediaList[0] || null
  const thumb = first?.thumbnail || first?.photo_image?.uri || raw.topImage || raw.thumbnailUrl || ''
  const videoUrl = first?.video_url || first?.playable_url || raw.videoUrl || ''
  if (videoUrl || first?.__typename === 'Video' || raw.isVideo) {
    return {
      mediaType: 'video',
      thumbnailUrl: thumb,
      mediaUrl: videoUrl || raw.url || '',
      durationSec: Number(first?.playable_duration_in_ms ? Math.round(first.playable_duration_in_ms / 1000) : (raw.duration || 0))
    }
  }
  if (mediaList.length > 1) {
    return { mediaType: 'carousel', thumbnailUrl: thumb, mediaUrl: thumb, durationSec: 0 }
  }
  if (thumb) {
    return { mediaType: 'image', thumbnailUrl: thumb, mediaUrl: thumb, durationSec: 0 }
  }
  return { mediaType: 'article', thumbnailUrl: '', mediaUrl: '', durationSec: 0 }
}

const mapRawFacebookPost = (raw, { matchedSource, matchedFrom, creatorAvgViews = 0 }) => {
  const pageName = String(raw.pageName || raw.user?.name || matchedSource?.name || '').trim()
  const handle = cleanHandle(raw.pageName || raw.facebookUrl || matchedSource?.handles?.facebook || '')
  const text = String(raw.text || raw.message || '').trim()
  const title = text
    ? text.split(/\r?\n/).find(Boolean).slice(0, 140)
    : `${pageName || 'Facebook'} Post`

  const id = String(raw.postId || raw.id || '')
  const url = raw.url || raw.topLevelUrl || ''
  const views = Number(raw.viewsCount || raw.videoViewCount || raw.views || 0)
  const likes = Number(raw.likes || raw.reactionsCount || 0)
  const comments = Number(raw.comments || raw.commentsCount || 0)
  const reposts = Number(raw.shares || raw.sharesCount || 0)

  const { mediaType, thumbnailUrl, mediaUrl, durationSec } = extractFbMedia(raw)

  const weight = matchedSource
    ? (Number(matchedSource.weight) || 1) + 0.05
    : (matchedFrom === 'custom_handle' ? 1.2 : 0.95)

  return normalizeItem({
    platform: 'facebook',
    id: id || url,
    sourceName: matchedSource ? matchedSource.name : (pageName || 'Facebook'),
    authorHandle: handle ? `@${handle}` : pageName,
    title,
    text,
    thumbnailUrl,
    url,
    publishedAt: raw.time || raw.timestamp || raw.publishedAt,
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
    updates.map(({ sourceId, avgViews }) => {
      const $set = { 'baselineMetrics.lastScrapedAt': new Date() }
      if (avgViews > 0) $set['baselineMetrics.avgViews'] = Math.round(avgViews)
      return TrackedSource.updateOne({ _id: sourceId }, { $set })
    })
  )
}

const applyOutlierMetrics = async (rawPosts, sourceByHandle) => {
  const byHandle = new Map()
  for (const p of rawPosts) {
    const h = cleanHandle(p.pageName || p.facebookUrl || '').toLowerCase()
    if (!h) continue
    if (!byHandle.has(h)) byHandle.set(h, [])
    byHandle.get(h).push(p)
  }

  const avgByHandle = new Map()
  const baselineUpdates = []

  for (const [handle, posts] of byHandle.entries()) {
    const viewVals = posts
      .map(p => Number(p.viewsCount || p.videoViewCount || p.views || 0))
      .filter(v => v > 0)

    const source = sourceByHandle.get(handle)
    const storedAvg = Number(source?.baselineMetrics?.avgViews || 0)
    const computedAvg = viewVals.length > 0
      ? viewVals.reduce((sum, v) => sum + v, 0) / viewVals.length
      : storedAvg

    const finalAvg = viewVals.length >= 2 ? computedAvg : (storedAvg || computedAvg)
    avgByHandle.set(handle, finalAvg)

    if (source?._id && finalAvg > 0) {
      baselineUpdates.push({ sourceId: source._id, avgViews: finalAvg })
    }
  }

  await persistBaselines(baselineUpdates)
  return avgByHandle
}

const fetchFacebook = async ({ topic = '', sources = [], customHandles = [], limit = 16 } = {}) => {
  if (!isApifyConfigured()) {
    return {
      platform: 'facebook',
      ok: false,
      items: [],
      error: 'APIFY_API_TOKEN is not configured',
      note: 'Set APIFY_API_TOKEN in backend/.env to crawl Facebook via Apify.'
    }
  }

  const cleanCustom = customHandles.map(cleanHandle).filter(Boolean)
  const fbSources = sources
    .filter(s => s.isActive !== false && s.handles && cleanHandle(s.handles.facebook))
    .sort((a, b) => (Number(b.weight) || 1) - (Number(a.weight) || 1))

  const sourceByHandle = new Map()
  for (const s of fbSources) {
    sourceByHandle.set(cleanHandle(s.handles.facebook).toLowerCase(), s)
  }

  const pages = []
  const seen = new Set()
  for (const h of cleanCustom) {
    const key = h.toLowerCase()
    if (!seen.has(key) && pages.length < MAX_PAGES_PER_RUN) {
      seen.add(key)
      pages.push(h)
    }
  }
  for (const s of fbSources) {
    const h = cleanHandle(s.handles.facebook)
    const key = h.toLowerCase()
    if (h && !seen.has(key) && pages.length < MAX_PAGES_PER_RUN) {
      seen.add(key)
      pages.push(h)
    }
  }

  if (pages.length === 0) {
    return {
      platform: 'facebook',
      ok: true,
      items: [],
      note: 'No Facebook pages configured for this niche.'
    }
  }

  const startUrls = pages.map(p => ({ url: `https://www.facebook.com/${p}` }))
  const actorId = getActorId('facebook')
  // Note: In apify/facebook-posts-scraper, resultsLimit applies PER page URL in startUrls
  const rawPosts = await runActorSync(
    actorId,
    {
      startUrls,
      resultsLimit: RESULTS_PER_PAGE
    },
    { timeoutSecs: 38, maxItems: pages.length * RESULTS_PER_PAGE }
  )

  const avgByHandle = await applyOutlierMetrics(rawPosts, sourceByHandle)
  const customSet = new Set(cleanCustom.map(h => h.toLowerCase()))

  const items = rawPosts
    .filter(p => p && (p.postId || p.url || p.text))
    .map(post => {
      const h = cleanHandle(post.pageName || post.facebookUrl || '').toLowerCase()
      const matchedSource = sourceByHandle.get(h) || null
      const matchedFrom = customSet.has(h)
        ? 'custom_handle'
        : (matchedSource ? 'curated' : 'topic_search')
      const creatorAvgViews = avgByHandle.get(h) || 0
      return mapRawFacebookPost(post, { matchedSource, matchedFrom, creatorAvgViews })
    })
    .slice(0, limit)

  return {
    platform: 'facebook',
    ok: true,
    items,
    note: items.length === 0
      ? `Apify (${actorId}) returned 0 Facebook posts for ${pages.length} page(s).`
      : `Crawled ${pages.length} Facebook page(s) via Apify.`
  }
}

const fetchFacebookUrl = async (url) => {
  if (!isApifyConfigured()) {
    throw new Error('APIFY_API_TOKEN is not configured')
  }
  const actorId = getActorId('facebook')
  const rawPosts = await runActorSync(
    actorId,
    {
      startUrls: [{ url }],
      resultsLimit: 1
    },
    { timeoutSecs: 30, maxItems: 1 }
  )
  const first = rawPosts[0]
  if (!first) return null
  return mapRawFacebookPost(first, { matchedSource: null, matchedFrom: 'manual', creatorAvgViews: 0 })
}

module.exports = {
  fetchFacebook,
  fetchFacebookUrl,
  mapRawFacebookPost
}
