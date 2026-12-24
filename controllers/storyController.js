const crypto = require('crypto')
const TrackedSource = require('../models/trackedSourceModel')
const StoryProject = require('../models/storyProjectModel')
const Script = require('../models/scriptModel')
const { gatherStoryData, fetchSinglePostByUrl } = require('../services/aggregatorService')
const { getSuggestedHeadlines } = require('../services/headlineFeedService')
const { normalizeItem } = require('../utils/normalizeItem')
const { isApifyConfigured } = require('../utils/apifyClient')

const CACHE_TTL_MS = 30 * 60 * 1000

const buildCacheKey = ({ nicheId, topicPrompt, customHandles, platforms, timeWindowHours }) => {
  const payload = JSON.stringify({
    nicheId: String(nicheId || ''),
    topic: String(topicPrompt).trim().toLowerCase(),
    handles: [...customHandles].map(h => h.toLowerCase()).sort(),
    platforms: [...platforms].map(p => p.toLowerCase()).sort(),
    hours: Number(timeWindowHours) || 0
  })
  return crypto.createHash('sha1').update(payload).digest('hex')
}

const detectPlatformFromUrl = (url = '') => {
  const lower = String(url).toLowerCase()
  if (lower.includes('youtube.com') || lower.includes('youtu.be')) return 'youtube'
  if (lower.includes('x.com') || lower.includes('twitter.com')) return 'x'
  if (lower.includes('instagram.com')) return 'instagram'
  if (lower.includes('tiktok.com')) return 'tiktok'
  if (lower.includes('facebook.com') || lower.includes('fb.watch')) return 'facebook'
  return 'manual'
}

const researchTopic = async (req, res) => {
  const {
    nicheId,
    topicPrompt,
    customHandles = [],
    platforms = ['news', 'youtube', 'x', 'instagram', 'tiktok', 'facebook'],
    timeWindowHours = 168,
    forceRefresh = false
  } = req.body

  if (!topicPrompt || !String(topicPrompt).trim()) {
    return res.status(400).json({ message: 'Topic prompt is required.' })
  }

  const resolvedNicheId = nicheId && String(nicheId).trim()
    ? String(nicheId).trim()
    : null

  const cleanTopic = String(topicPrompt).trim()
  const cleanHandles = (Array.isArray(customHandles) ? customHandles : String(customHandles).split(','))
    .map(h => String(h).trim().replace(/^@+/, ''))
    .filter(Boolean)
  const cleanPlatforms = Array.isArray(platforms) && platforms.length > 0
    ? platforms
    : ['news', 'youtube', 'x', 'instagram', 'tiktok', 'facebook']

  const cacheKey = buildCacheKey({
    nicheId: resolvedNicheId,
    topicPrompt: cleanTopic,
    customHandles: cleanHandles,
    platforms: cleanPlatforms,
    timeWindowHours
  })

  if (!forceRefresh) {
    const cached = await StoryProject.findOne({
      userId: req.session.user.id,
      cacheKey,
      cacheExpiresAt: { $gt: new Date() }
    }).sort({ createdAt: -1 })

    if (cached) {
      const hadMissingTokenError =
        isApifyConfigured() &&
        Array.isArray(cached.adapterStatus) &&
        cached.adapterStatus.some(st => String(st?.error || '').includes('APIFY_API_TOKEN is not configured'))
      if (!hadMissingTokenError) {
        return res.json({ ...cached.toObject(), fromCache: true })
      }
    }
  }

  let activeSources = []
  if (resolvedNicheId) {
    const userId = req.session?.user?.id || null
    activeSources = userId
      ? await TrackedSource.find({ userId, nicheId: resolvedNicheId, isActive: true }).lean()
      : []
    if (activeSources.length === 0) {
      activeSources = await TrackedSource.find({ userId: null, nicheId: resolvedNicheId, isActive: true }).lean()
    }
  }

  const { items, adapterStatus } = await gatherStoryData({
    topic: cleanTopic,
    sources: activeSources,
    customHandles: cleanHandles,
    platforms: cleanPlatforms,
    timeWindowHours
  })

  const story = await StoryProject.create({
    userId: req.session.user.id,
    nicheId: resolvedNicheId,
    topicPrompt: cleanTopic,
    customHandles: cleanHandles,
    platforms: cleanPlatforms,
    timeWindowHours: Number(timeWindowHours) || 0,
    items,
    adapterStatus,
    cacheKey,
    cacheExpiresAt: new Date(Date.now() + CACHE_TTL_MS)
  })

  return res.status(201).json({ ...story.toObject(), fromCache: false })
}

const listStories = async (req, res) => {
  const filter = {}
  if (req.session?.user?.role !== 'admin' && req.session?.user?.id) {
    filter.userId = req.session.user.id
  }
  if (req.query.nicheId && String(req.query.nicheId).trim()) {
    filter.nicheId = String(req.query.nicheId).trim()
  }

  const stories = await StoryProject.find(filter)
    .select('nicheId topicPrompt customHandles platforms timeWindowHours adapterStatus createdAt updatedAt items.selectedForScript items.excluded')
    .sort({ createdAt: -1 })
    .limit(30)
    .lean()

  const storyIds = stories.map(s => s._id)
  const scripts = storyIds.length
    ? await Script.find({ storyId: { $in: storyIds } })
      .select('_id storyId title version updatedAt')
      .sort({ updatedAt: -1 })
      .lean()
    : []

  const scriptsByStory = new Map()
  for (const sc of scripts) {
    const key = sc.storyId.toString()
    if (!scriptsByStory.has(key)) scriptsByStory.set(key, [])
    scriptsByStory.get(key).push(sc)
  }

  const formatted = stories.map(s => {
    const storyScripts = scriptsByStory.get(s._id.toString()) || []
    const latest = storyScripts[0] || null
    return {
      _id: s._id,
      topicPrompt: s.topicPrompt,
      customHandles: s.customHandles || [],
      platforms: s.platforms || [],
      timeWindowHours: s.timeWindowHours,
      adapterStatus: s.adapterStatus || [],
      totalCards: (s.items || []).filter(i => !i.excluded).length,
      selectedCards: (s.items || []).filter(i => i.selectedForScript && !i.excluded).length,
      scriptCount: storyScripts.length,
      latestScript: latest ? { _id: latest._id, title: latest.title, version: latest.version } : null,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt
    }
  })

  return res.json(formatted)
}

const getStory = async (req, res) => {
  const story = await StoryProject.findById(req.params.id)
  if (!story) return res.status(404).json({ message: 'Story not found' })
  return res.json(story)
}

const deleteStory = async (req, res) => {
  const deleted = await StoryProject.findByIdAndDelete(req.params.id)
  if (!deleted) return res.status(404).json({ message: 'Story not found' })
  return res.json({ deleted: true, id: req.params.id })
}

const updateStoryItem = async (req, res) => {
  const { id, uid } = req.params
  const decodedUid = decodeURIComponent(uid)
  const story = await StoryProject.findById(id)
  if (!story) return res.status(404).json({ message: 'Story not found' })

  const item = story.items.find(i => i.uid === decodedUid)
  if (!item) return res.status(404).json({ message: 'Item not found in story' })

  if (typeof req.body.selectedForScript === 'boolean') {
    item.selectedForScript = req.body.selectedForScript
  }
  if (typeof req.body.excluded === 'boolean') {
    item.excluded = req.body.excluded
    if (item.excluded) item.selectedForScript = false
  }

  await story.save()
  return res.json(item)
}

const addManualItem = async (req, res) => {
  const { id } = req.params
  const { url, title = '', sourceName = '', authorHandle = '', text = '', platform } = req.body

  if (!url || !String(url).trim()) {
    return res.status(400).json({ message: 'URL is required' })
  }

  const story = await StoryProject.findById(id)
  if (!story) return res.status(404).json({ message: 'Story not found' })

  const cleanUrl = String(url).trim()
  const detectedPlatform = platform || detectPlatformFromUrl(cleanUrl)

  let enriched = null
  if (!title && !text) {
    try {
      enriched = await fetchSinglePostByUrl(cleanUrl)
    } catch {
      enriched = null
    }
  }

  const item = enriched
    ? {
        ...enriched,
        sourceName: sourceName || enriched.sourceName,
        authorHandle: authorHandle ? `@${authorHandle.replace(/^@+/, '')}` : enriched.authorHandle,
        selectedForScript: true,
        isManual: true
      }
    : normalizeItem({
        platform: detectedPlatform,
        id: cleanUrl,
        sourceName: sourceName || (authorHandle ? `@${authorHandle.replace(/^@+/, '')}` : 'Manual Link'),
        authorHandle: authorHandle ? `@${authorHandle.replace(/^@+/, '')}` : '',
        title: title || cleanUrl,
        text: text || 'Manually added reference link.',
        url: cleanUrl,
        publishedAt: new Date(),
        matchedFrom: 'manual',
        sourceWeight: 1.5,
        isManual: true
      })

  story.items.unshift(item)
  await story.save()
  return res.status(201).json(item)
}

const createStoryFromPosts = async (req, res) => {
  const { topic = '', nicheId = null, posts = [] } = req.body
  if (!Array.isArray(posts) || posts.length === 0) {
    return res.status(400).json({ message: 'Select at least 1 post to create a chained story.' })
  }

  const normalizedItems = posts.slice(0, 20).map((post, idx) => {
    const base = normalizeItem({
      platform: post.platform || detectPlatformFromUrl(post.url || ''),
      id: post.uid || post.url || `post-${Date.now()}-${idx}`,
      sourceName: post.sourceName || post.authorHandle || 'Tracked Source',
      authorHandle: post.authorHandle || '',
      title: post.title || post.text || `Selected Post ${idx + 1}`,
      text: post.text || post.title || '',
      thumbnailUrl: post.thumbnailUrl || '',
      url: post.url || '',
      publishedAt: post.publishedAt || new Date(),
      metrics: post.metrics || {},
      mediaType: post.mediaType || 'article',
      mediaUrl: post.mediaUrl || '',
      durationSec: Number(post.durationSec || 0),
      transcript: post.transcript || '',
      creatorAvgViews: Number(post.creatorAvgViews || 0),
      outlierRatio: Number(post.outlierRatio || 0),
      matchedFrom: 'curated',
      sourceWeight: 1.5
    })
    return {
      ...base,
      uid: post.uid || base.uid,
      selectedForScript: true,
      excluded: false
    }
  })

  const storyTitle = String(topic || normalizedItems[0]?.title || 'Chained Multi-Post Story').trim().slice(0, 180)
  const platformsUsed = Array.from(new Set(normalizedItems.map(i => i.platform).filter(Boolean)))

  const story = await StoryProject.create({
    userId: req.session.user.id,
    nicheId: nicheId || undefined,
    topicPrompt: storyTitle,
    platforms: platformsUsed,
    items: normalizedItems,
    adapterStatus: []
  })

  return res.status(201).json(story)
}

const listHeadlines = async (req, res) => {
  const forceRefresh = req.query.refresh === 'true' || req.query.refresh === '1'
  const limit = Math.min(60, Math.max(6, Number(req.query.limit) || 36))
  const nicheId = req.query.nicheId ? String(req.query.nicheId).trim() : null
  const rawWindow = req.query.timeWindowHours
  const timeWindowHours = (rawWindow === '0' || rawWindow === 0)
    ? 0
    : (rawWindow !== undefined && rawWindow !== '' ? Number(rawWindow) : 168)
  const rawSocial = String(req.query.includeSocial || (forceRefresh ? 'live' : 'cached')).toLowerCase()
  const includeSocial = !forceRefresh
    ? 'cached'
    : (rawSocial === 'false' || rawSocial === 'none'
        ? 'none'
        : (rawSocial === 'cached' ? 'cached' : 'live'))

  const data = await getSuggestedHeadlines({
    nicheId,
    forceRefresh,
    limit,
    timeWindowHours,
    includeSocial
  })
  return res.json(data)
}

module.exports = {
  researchTopic,
  createStoryFromPosts,
  listHeadlines,
  listStories,
  getStory,
  deleteStory,
  updateStoryItem,
  addManualItem
}
