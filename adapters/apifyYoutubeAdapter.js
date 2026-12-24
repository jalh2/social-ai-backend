const TrackedSource = require('../models/trackedSourceModel')
const { isApifyConfigured, getActorId, runActorSync } = require('../utils/apifyClient')
const { normalizeItem, computeOutlierRatio } = require('../utils/normalizeItem')
const { formatTranscriptSegmentsWithTimestamps, formatSecToTimestamp } = require('../utils/clipSection')
const {
  buildPlatformProfileUrl,
  validateHandleSyntax,
  verifyOrResolveYouTubeHandle
} = require('../utils/handleValidator')

const MAX_CHANNELS_PER_RUN = 4
const RESULTS_PER_QUERY = 8

const cleanChannelHandle = (h = '') =>
  String(h || '')
    .trim()
    .replace(/^https?:\/\/(www\.)?youtube\.com\/(@|c\/|channel\/|user\/)?/i, '')
    .replace(/^@+/, '')
    .split(/[/?#]/)[0]
    .trim()

const parseDurationToSec = (duration) => {
  if (typeof duration === 'number' && Number.isFinite(duration)) return Math.max(0, Math.round(duration))
  const str = String(duration || '').trim()
  if (!str) return 0
  const parts = str.split(':').map(Number)
  if (parts.some(Number.isNaN)) return 0
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  return parts[0] || 0
}

const extractVideoId = (raw = {}) => {
  if (raw.id) return String(raw.id)
  const url = String(raw.url || '')
  const watchMatch = url.match(/[?&]v=([a-zA-Z0-9_-]{6,})/)
  if (watchMatch) return watchMatch[1]
  const shortMatch = url.match(/\/shorts\/([a-zA-Z0-9_-]{6,})/)
  if (shortMatch) return shortMatch[1]
  const youtuBeMatch = url.match(/youtu\.be\/([a-zA-Z0-9_-]{6,})/)
  return youtuBeMatch ? youtuBeMatch[1] : ''
}

const tryFetchTranscript = async (videoId, { maxChars = 12000 } = {}) => {
  if (!videoId) return ''
  try {
    const mod = await import('youtube-transcript-plus')
    const fetchTranscript = mod.fetchTranscript || mod.default?.fetchTranscript
    if (typeof fetchTranscript !== 'function') return ''
    const segments = await Promise.race([
      fetchTranscript(videoId),
      new Promise((_, reject) => setTimeout(() => reject(new Error('transcript timeout')), 4500))
    ])
    if (!Array.isArray(segments) || segments.length === 0) return ''
    return formatTranscriptSegmentsWithTimestamps(segments, { maxChars })
  } catch {
    return ''
  }
}

const mapRawYouTubeVideo = (raw, { matchedSource, matchedFrom, creatorAvgViews = 0 }) => {
  const videoId = extractVideoId(raw)
  const channelName = String(raw.channelName || raw.channelTitle || raw.author || '').trim()
  const channelHandle = cleanChannelHandle(raw.channelUsername || raw.channelUrl || channelName)
  const url = raw.url || (videoId ? `https://www.youtube.com/watch?v=${videoId}` : '')
  const views = Number(raw.viewCount || raw.views || 0)
  const likes = Number(raw.likes || raw.likeCount || 0)
  const comments = Number(raw.commentsCount || raw.commentCount || 0)
  const durationSec = parseDurationToSec(raw.duration)

  const subtitleText = Array.isArray(raw.subtitles)
    ? raw.subtitles
        .map(s => {
          const txt = String(s?.plaintext || s?.text || '').trim()
          if (!txt) return ''
          const start = Number(s?.start ?? s?.offset)
          return Number.isFinite(start) && start >= 0 ? `[${formatSecToTimestamp(start)}] ${txt}` : txt
        })
        .filter(Boolean)
        .join(' ')
        .trim()
    : String(raw.transcript || '')

  const weight = matchedSource
    ? (Number(matchedSource.weight) || 1) + 0.15
    : (matchedFrom === 'custom_handle' ? 1.25 : 0.95)

  return normalizeItem({
    platform: 'youtube',
    id: videoId || url,
    sourceName: matchedSource ? matchedSource.name : (channelName || 'YouTube'),
    authorHandle: channelHandle ? `@${channelHandle}` : channelName,
    title: raw.title || '',
    text: raw.text || raw.description || raw.title || '',
    thumbnailUrl: raw.thumbnailUrl || raw.thumbnail || (videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : ''),
    url,
    publishedAt: raw.date || raw.publishedAt || raw.uploadDate,
    metrics: { views, likes, comments, reposts: 0 },
    mediaType: 'video',
    mediaUrl: url,
    durationSec,
    transcript: subtitleText,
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

const applyOutlierMetrics = async (rawVideos, ytSources) => {
  const byChannel = new Map()
  for (const v of rawVideos) {
    const key = String(v.channelName || v.channelUsername || '').toLowerCase().trim()
    if (!key) continue
    if (!byChannel.has(key)) byChannel.set(key, [])
    byChannel.get(key).push(v)
  }

  const avgByChannel = new Map()
  const baselineUpdates = []

  for (const [chanKey, videos] of byChannel.entries()) {
    const viewVals = videos.map(v => Number(v.viewCount || v.views || 0)).filter(v => v > 0)
    const matchedSource = ytSources.find(s => {
      const target = cleanChannelHandle(s.handles?.youtube).toLowerCase()
      return target && (chanKey.includes(target) || target.includes(chanKey))
    })

    const storedAvg = Number(matchedSource?.baselineMetrics?.avgViews || 0)
    const computedAvg = viewVals.length > 0
      ? viewVals.reduce((sum, v) => sum + v, 0) / viewVals.length
      : storedAvg

    const finalAvg = viewVals.length >= 2 ? computedAvg : (storedAvg || computedAvg)
    avgByChannel.set(chanKey, finalAvg)

    if (matchedSource?._id && finalAvg > 0) {
      const subs = Number(videos[0]?.numberOfSubscribers || 0)
      baselineUpdates.push({ sourceId: matchedSource._id, avgViews: finalAvg, followerCount: subs })
    }
  }

  await persistBaselines(baselineUpdates)
  return avgByChannel
}

const parseRelativeAgoToDate = (agoStr = '') => {
  const s = String(agoStr || '').trim().toLowerCase()
  if (!s) return new Date()
  const match = s.match(/(\d+)\s*(second|minute|hour|day|week|month|year)s?\s+ago/i)
  if (!match) return new Date()
  const num = Number(match[1]) || 0
  const unit = match[2].toLowerCase()
  const multMs = {
    second: 1000,
    minute: 60 * 1000,
    hour: 3600 * 1000,
    day: 24 * 3600 * 1000,
    week: 7 * 24 * 3600 * 1000,
    month: 30 * 24 * 3600 * 1000,
    year: 365 * 24 * 3600 * 1000
  }[unit] || 0
  return new Date(Date.now() - num * multMs)
}

/**
 * Zero-cost ($0, ~1.2s) YouTube trending discovery via `yt-search`.
 * Used automatically whenever Apify is unconfigured, over monthly quota, or times out.
 */
const fetchYouTubeViaYtSearch = async ({
  topic = '',
  sources = [],
  limit = 12,
  timeWindowHours = 168
} = {}) => {
  try {
    const yts = require('yt-search')
    const ytSources = (sources || [])
      .filter(s => s.isActive !== false && (s.handles?.youtube || s.category === 'podcasts' || s.category === 'culture'))
      .sort((a, b) => (Number(b.weight) || 1) - (Number(a.weight) || 1))

    const queries = []
    const cleanTopic = String(topic || '').trim()
    if (cleanTopic) queries.push(cleanTopic)
    for (const s of ytSources.slice(0, 2)) {
      if (s.name && !queries.includes(s.name)) queries.push(s.name)
    }
    if (queries.length === 0) return []

    const settled = await Promise.allSettled(
      queries.slice(0, 3).map(q =>
        Promise.race([
          yts({ query: q }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('yt-search timeout')), 6000))
        ])
      )
    )

    const rawVideos = settled
      .filter(r => r.status === 'fulfilled')
      .flatMap(r => (Array.isArray(r.value?.videos) ? r.value.videos.slice(0, 8) : []))

    const cutoffMs = Number(timeWindowHours) > 0
      ? Date.now() - Number(timeWindowHours) * 3600 * 1000
      : 0

    const seenIds = new Set()
    const mapped = []

    for (const v of rawVideos) {
      const vid = String(v.videoId || '').trim()
      if (!vid || seenIds.has(vid)) continue
      seenIds.add(vid)

      const pubDate = parseRelativeAgoToDate(v.ago || v.timestamp || '')
      if (cutoffMs > 0 && pubDate.getTime() < cutoffMs) continue

      const authorHandle = cleanChannelHandle(v.author?.url || v.author?.name || '')
      const chanLower = String(v.author?.name || authorHandle || '').toLowerCase()
      const matchedSource = ytSources.find(s => {
        const h = cleanChannelHandle(s.handles?.youtube).toLowerCase()
        const n = String(s.name || '').toLowerCase()
        return (h && chanLower.includes(h)) || (n && chanLower === n)
      }) || null

      const views = Number(v.views || 0)
      const storedAvg = Number(matchedSource?.baselineMetrics?.avgViews || 0)

      mapped.push(
        normalizeItem({
          platform: 'youtube',
          id: vid,
          sourceName: matchedSource ? matchedSource.name : (v.author?.name || 'YouTube'),
          authorHandle: authorHandle ? `@${authorHandle}` : (v.author?.name || ''),
          title: v.title || '',
          text: v.description || v.title || '',
          thumbnailUrl: v.thumbnail || v.image || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
          url: v.url || `https://www.youtube.com/watch?v=${vid}`,
          publishedAt: pubDate,
          metrics: { views, likes: 0, comments: 0, reposts: 0 },
          mediaType: 'video',
          mediaUrl: v.url || `https://www.youtube.com/watch?v=${vid}`,
          durationSec: Number(v.seconds || 0),
          creatorAvgViews: storedAvg,
          outlierRatio: computeOutlierRatio(views, storedAvg),
          matchedFrom: matchedSource ? 'curated' : 'topic_search',
          sourceWeight: matchedSource ? (Number(matchedSource.weight) || 1) + 0.15 : 0.95
        })
      )
      if (mapped.length >= limit) break
    }

    return mapped
  } catch {
    return []
  }
}

const mapHoursToYoutubeDateFilter = (hours = 0) => {
  const h = Number(hours) || 0
  if (h <= 0) return null
  if (h <= 24) return 'today'
  if (h <= 168) return 'week'
  if (h <= 720) return 'month'
  return 'year'
}

const fetchYouTube = async ({
  topic = '',
  sources = [],
  customHandles = [],
  limit = 16,
  timeWindowHours = 0,
  skipTranscripts = false
} = {}) => {
  if (!isApifyConfigured()) {
    const fallbackItems = await fetchYouTubeViaYtSearch({ topic, sources, limit, timeWindowHours })
    return {
      platform: 'youtube',
      ok: fallbackItems.length > 0,
      items: fallbackItems,
      error: fallbackItems.length > 0 ? '' : 'APIFY_API_TOKEN is not configured',
      note: fallbackItems.length > 0
        ? `Loaded ${fallbackItems.length} YouTube videos via free yt-search.`
        : 'Set APIFY_API_TOKEN in backend/.env to crawl YouTube via Apify.'
    }
  }

  const cleanCustom = customHandles.map(cleanChannelHandle).filter(Boolean)
  const ytSources = sources
    .filter(s => s.isActive !== false && s.handles && cleanChannelHandle(s.handles.youtube))
    .sort((a, b) => (Number(b.weight) || 1) - (Number(a.weight) || 1))

  const startUrls = []
  const seen = new Set()
  for (const h of cleanCustom.slice(0, 2)) {
    const key = h.toLowerCase()
    const profileUrl = buildPlatformProfileUrl('youtube', h, { youtubeTab: 'videos' })
    if (profileUrl && !seen.has(key)) {
      seen.add(key)
      startUrls.push({ url: profileUrl })
    }
  }
  for (const s of ytSources) {
    if (startUrls.length >= MAX_CHANNELS_PER_RUN) break
    let rawYt = String(s.handles.youtube || '').trim()
    const syntax = validateHandleSyntax('youtube', rawYt)
    if (!syntax.valid && syntax.needsResolution) {
      const resolved = await verifyOrResolveYouTubeHandle(rawYt, s.name)
      if (resolved.handle) {
        rawYt = resolved.handle
        s.handles.youtube = resolved.handle
        if (s._id && TrackedSource?.db?.readyState === 1) {
          TrackedSource.updateOne(
            { _id: s._id },
            { $set: { 'handles.youtube': resolved.handle, 'handleStatus.youtube': 'verified' } }
          ).catch(() => {})
        }
      } else {
        continue
      }
    }
    const profileUrl = buildPlatformProfileUrl('youtube', rawYt, { youtubeTab: 'videos' })
    const key = rawYt.toLowerCase()
    if (profileUrl && !seen.has(key)) {
      seen.add(key)
      startUrls.push({ url: profileUrl })
    }
  }

  const cleanTopic = String(topic || '').trim()
  const actorInput = {
    maxResults: RESULTS_PER_QUERY,
    maxResultsShorts: 4,
    maxResultStreams: 0
  }
  // Avoid combining searchQueries + channel startUrls in one run (causes 38s container timeouts)
  if (cleanTopic) {
    actorInput.searchQueries = [cleanTopic]
    const dateFilter = mapHoursToYoutubeDateFilter(timeWindowHours)
    if (dateFilter) {
      actorInput.dateFilter = dateFilter
    }
  } else if (startUrls.length > 0) {
    actorInput.startUrls = startUrls
  }

  if (!actorInput.searchQueries && !actorInput.startUrls) {
    return {
      platform: 'youtube',
      ok: true,
      items: [],
      note: 'No YouTube channels or topic query provided.'
    }
  }

  const actorId = getActorId('youtube')
  let rawVideos = []
  try {
    rawVideos = await runActorSync(actorId, actorInput, {
      timeoutSecs: 35,
      maxItems: Math.max(14, limit + 2)
    })
  } catch (apifyErr) {
    const freeFallback = await fetchYouTubeViaYtSearch({ topic, sources, limit, timeWindowHours })
    if (freeFallback.length > 0) {
      return {
        platform: 'youtube',
        ok: true,
        items: freeFallback,
        error: '',
        note: `Loaded ${freeFallback.length} YouTube videos via free yt-search (${apifyErr.code || 'Apify fallback'}).`
      }
    }
    throw apifyErr
  }

  const avgByChannel = await applyOutlierMetrics(rawVideos, ytSources)
  const customSet = new Set(cleanCustom.map(h => h.toLowerCase()))

  const items = rawVideos
    .filter(v => v && (v.id || v.url || v.title))
    .map(video => {
      const chanKey = String(video.channelName || video.channelUsername || '').toLowerCase().trim()
      const matchedSource = ytSources.find(s => {
        const target = cleanChannelHandle(s.handles?.youtube).toLowerCase()
        return target && (chanKey.includes(target) || target.includes(chanKey))
      }) || null
      const matchedCustom = [...customSet].some(h => chanKey.includes(h))
      const matchedFrom = matchedCustom
        ? 'custom_handle'
        : (matchedSource ? 'curated' : 'topic_search')
      const creatorAvgViews = avgByChannel.get(chanKey) || 0
      return mapRawYouTubeVideo(video, { matchedSource, matchedFrom, creatorAvgViews })
    })
    .slice(0, limit)

  // Fast free transcript enrichment via youtube-transcript-plus for top 3 items
  if (!skipTranscripts) {
    await Promise.allSettled(
      items.slice(0, 3).map(async (item) => {
        if (item.transcript) return
        const videoId = item.uid.replace(/^youtube:/, '')
        const transcript = await tryFetchTranscript(videoId)
        if (transcript) {
          item.transcript = transcript
        }
      })
    )
  }

  return {
    platform: 'youtube',
    ok: true,
    items,
    note: items.length === 0
      ? `Apify (${actorId}) returned 0 YouTube videos.`
      : `Crawled YouTube via Apify (${items.length} videos).`
  }
}

const fetchYouTubeUrl = async (url) => {
  if (!isApifyConfigured()) {
    throw new Error('APIFY_API_TOKEN is not configured')
  }
  const actorId = getActorId('youtube')
  const rawVideos = await runActorSync(
    actorId,
    {
      startUrls: [{ url }],
      maxResults: 1,
      maxResultsShorts: 1,
      maxResultStreams: 0
    },
    { timeoutSecs: 30, maxItems: 1 }
  )
  const first = rawVideos[0]
  if (!first) return null
  const item = mapRawYouTubeVideo(first, { matchedSource: null, matchedFrom: 'manual', creatorAvgViews: 0 })
  if (!item.transcript) {
    const videoId = item.uid.replace(/^youtube:/, '')
    const transcript = await tryFetchTranscript(videoId)
    if (transcript) item.transcript = transcript
  }
  return item
}

module.exports = {
  fetchYouTube,
  fetchYouTubeUrl,
  fetchYouTubeViaYtSearch,
  mapRawYouTubeVideo,
  tryFetchTranscript
}
