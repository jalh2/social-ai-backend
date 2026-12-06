const ytSearch = require('yt-search')
const { normalizeItem } = require('../utils/normalizeItem')

const parseRelativeAgoToDate = (ago = '') => {
  const str = String(ago || '').toLowerCase()
  const match = str.match(/(\d+)\s+(second|minute|hour|day|week|month|year)/)
  if (!match) return new Date()
  const amount = Number(match[1])
  const unit = match[2]
  const msMap = {
    second: 1000,
    minute: 60 * 1000,
    hour: 60 * 60 * 1000,
    day: 24 * 60 * 60 * 1000,
    week: 7 * 24 * 60 * 60 * 1000,
    month: 30 * 24 * 60 * 60 * 1000,
    year: 365 * 24 * 60 * 60 * 1000
  }
  return new Date(Date.now() - amount * (msMap[unit] || 0))
}

const tryFetchTranscriptPreview = async (videoId) => {
  try {
    const mod = await import('youtube-transcript-plus')
    const fetchTranscript = mod.fetchTranscript || mod.default?.fetchTranscript
    if (typeof fetchTranscript !== 'function') return ''
    const segments = await Promise.race([
      fetchTranscript(videoId),
      new Promise((_, reject) => setTimeout(() => reject(new Error('transcript timeout')), 3500))
    ])
    if (!Array.isArray(segments) || segments.length === 0) return ''
    return segments.map(s => s.text).join(' ').slice(0, 650)
  } catch {
    return ''
  }
}

const fetchYouTube = async ({ topic, sources = [], customHandles = [], limit = 16 }) => {
  const ytSources = sources.filter(s => s.isActive && s.handles && s.handles.youtube)
  const cleanCustom = customHandles.map(h => String(h).trim().replace(/^@+/, '')).filter(Boolean)

  const queries = [
    { q: `${topic} hip hop`, matchedFrom: 'topic_search' },
    { q: `${topic} podcast OR interview`, matchedFrom: 'topic_search' }
  ]

  // Include top 2 custom handles directly in YouTube searches if provided
  cleanCustom.slice(0, 2).forEach(handle => {
    queries.push({ q: `${topic} ${handle}`, matchedFrom: 'custom_handle' })
  })

  const settled = await Promise.allSettled(
    queries.map(async ({ q, matchedFrom }) => {
      const res = await ytSearch(q)
      return (res.videos || []).slice(0, 10).map(v => ({ video: v, defaultMatch: matchedFrom }))
    })
  )

  const seenIds = new Set()
  const rawVideos = []
  for (const res of settled) {
    if (res.status !== 'fulfilled') continue
    for (const entry of res.value) {
      if (!entry.video?.videoId || seenIds.has(entry.video.videoId)) continue
      seenIds.add(entry.video.videoId)
      rawVideos.push(entry)
    }
  }

  const items = rawVideos.map(({ video, defaultMatch }) => {
    const channelName = String(video.author?.name || '').trim()
    const channelLower = channelName.toLowerCase()

    const matchedSource = ytSources.find(s => {
      const target = s.handles.youtube.toLowerCase()
      return channelLower.includes(target) || target.includes(channelLower)
    })

    const matchedCustom = cleanCustom.find(h =>
      channelLower.includes(h.toLowerCase()) || String(video.title || '').toLowerCase().includes(h.toLowerCase())
    )

    const matchedFrom = matchedCustom
      ? 'custom_handle'
      : (matchedSource ? 'curated' : defaultMatch)

    const weight = matchedSource ? matchedSource.weight + 0.15 : (matchedCustom ? 1.25 : 0.95)
    const durationNote = video.timestamp ? `[${video.timestamp}] ` : ''

    return normalizeItem({
      platform: 'youtube',
      id: video.videoId,
      sourceName: matchedSource ? matchedSource.name : (channelName || 'YouTube'),
      authorHandle: channelName,
      title: video.title || '',
      text: `${durationNote}${video.description || video.title || ''}`,
      thumbnailUrl: video.thumbnail || video.image || '',
      url: video.url || `https://www.youtube.com/watch?v=${video.videoId}`,
      publishedAt: parseRelativeAgoToDate(video.ago),
      metrics: {
        views: Number(video.views) || 0
      },
      matchedFrom,
      sourceWeight: weight
    })
  })

  // Sort briefly so we enrich the top 2 videos with transcript previews
  items.sort((a, b) => (b.sourceWeight * Math.log10((b.metrics.views || 1) + 10)) - (a.sourceWeight * Math.log10((a.metrics.views || 1) + 10)))

  const top = items.slice(0, limit)
  await Promise.allSettled(
    top.slice(0, 2).map(async (item) => {
      const videoId = item.uid.replace('youtube:', '')
      const preview = await tryFetchTranscriptPreview(videoId)
      if (preview) {
        item.text = `Transcript preview: ${preview}`
      }
    })
  )

  return {
    platform: 'youtube',
    ok: top.length > 0 || settled.some(r => r.status === 'fulfilled'),
    items: top,
    note: top.length === 0 ? 'No matching YouTube clips found.' : ''
  }
}

module.exports = { fetchYouTube }
