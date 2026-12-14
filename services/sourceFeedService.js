const TrackedSource = require('../models/trackedSourceModel')
const SourceFeedSnapshot = require('../models/sourceFeedSnapshotModel')
const { isApifyConfigured, getActorId, runActorSync } = require('../utils/apifyClient')
const { computeOutlierRatio } = require('../utils/normalizeItem')
const { generateStructuredJson } = require('../utils/llmClient')
const { mapRawInstagramPost } = require('../adapters/apifyInstagramAdapter')
const { mapRawTikTokPost } = require('../adapters/apifyTikTokAdapter')
const { mapRawTweet } = require('../adapters/apifyXAdapter')
const { mapRawYouTubeVideo } = require('../adapters/apifyYoutubeAdapter')
const { mapRawFacebookPost } = require('../adapters/apifyFacebookAdapter')
const {
  cleanPlatformHandle,
  validateHandleSyntax,
  buildPlatformProfileUrl,
  verifyOrResolveYouTubeHandle,
  verifyXHandleLive,
  verifyTikTokHandleLive
} = require('../utils/handleValidator')

const CRAWLABLE_PLATFORMS = ['instagram', 'tiktok', 'x', 'youtube', 'facebook']

const getAvailablePlatforms = (source) => {
  const handles = source?.handles || {}
  return CRAWLABLE_PLATFORMS
    .filter(p => Boolean(String(handles[p] || '').trim()))
    .map(p => ({
      platform: p,
      handle: String(handles[p]).trim()
    }))
}

const getPerformanceMetric = (item, useViews) => {
  const m = item?.metrics || {}
  if (useViews) return Number(m.views || 0)
  return Number(m.likes || 0) + Number(m.comments || 0) * 3 + Number(m.reposts || 0) * 2
}

const rankFeedItems = (items = []) => {
  if (!Array.isArray(items) || items.length === 0) {
    return { allItems: [], mostViral: [], leastViral: [], metricMode: 'views' }
  }

  const withViewsCount = items.filter(i => Number(i.metrics?.views || 0) > 0).length
  const useViews = withViewsCount >= Math.max(1, Math.ceil(items.length * 0.4))

  const sortedDesc = [...items].sort((a, b) => {
    const diff = getPerformanceMetric(b, useViews) - getPerformanceMetric(a, useViews)
    if (diff !== 0) return diff
    return (Number(b.metrics?.likes || 0) - Number(a.metrics?.likes || 0))
  })

  if (sortedDesc.length === 1) {
    return {
      allItems: sortedDesc,
      mostViral: sortedDesc,
      leastViral: [],
      metricMode: useViews ? 'views' : 'engagement'
    }
  }

  const splitCount = Math.min(6, Math.max(1, Math.floor(sortedDesc.length / 2)))
  const mostViral = sortedDesc.slice(0, splitCount)
  const leastViral = sortedDesc.slice(-splitCount).reverse()

  return {
    allItems: sortedDesc,
    mostViral,
    leastViral,
    metricMode: useViews ? 'views' : 'engagement'
  }
}

const crawlSinglePlatformRaw = async (source, platform, rawHandle, limit) => {
  const actorId = getActorId(platform)

  if (platform === 'youtube') {
    let ytHandle = String(rawHandle || '').trim()
    const syntax = validateHandleSyntax('youtube', ytHandle)

    if (!syntax.valid) {
      const resolved = await verifyOrResolveYouTubeHandle(ytHandle, source?.name || '')
      if (!resolved.handle) {
        const err = new Error(
          `Could not resolve "${ytHandle}" to a valid YouTube @handle. Click Edit on ${source?.name || 'this source'} to set its exact YouTube @handle.`
        )
        err.statusCode = 422
        if (source?._id) {
          await TrackedSource.updateOne(
            { _id: source._id },
            { $set: { 'handleStatus.youtube': 'invalid', 'handleStatus.lastVerifiedAt': new Date() } }
          )
        }
        throw err
      }
      ytHandle = resolved.handle
      if (source?._id) {
        await TrackedSource.updateOne(
          { _id: source._id },
          {
            $set: {
              'handles.youtube': ytHandle,
              'handleStatus.youtube': resolved.status || 'verified',
              'handleStatus.lastVerifiedAt': new Date()
            }
          }
        )
        if (source.handles) source.handles.youtube = ytHandle
      }
    } else {
      ytHandle = syntax.clean
    }

    const startUrl = buildPlatformProfileUrl('youtube', ytHandle)
    if (!startUrl) {
      const err = new Error(`Invalid YouTube handle "${rawHandle}".`)
      err.statusCode = 400
      throw err
    }

    const rawVideos = await runActorSync(
      actorId,
      {
        startUrls: [{ url: startUrl }],
        maxResults: limit,
        maxResultsShorts: Math.min(8, limit),
        maxResultStreams: 0
      },
      { timeoutSecs: 45, maxItems: limit }
    )
    return rawVideos
      .filter(v => v && (v.id || v.url || v.title))
      .map(v => mapRawYouTubeVideo(v, { matchedSource: source, matchedFrom: 'curated', creatorAvgViews: 0 }))
  }

  const syntax = validateHandleSyntax(platform, rawHandle)
  if (!syntax.valid || !syntax.clean) {
    if (source?._id) {
      await TrackedSource.updateOne(
        { _id: source._id },
        { $set: { [`handleStatus.${platform}`]: 'invalid', 'handleStatus.lastVerifiedAt': new Date() } }
      )
    }
    const err = new Error(syntax.reason || `Invalid ${platform} handle "${rawHandle}".`)
    err.statusCode = 400
    throw err
  }
  const handle = syntax.clean

  if (platform === 'instagram') {
    const rawPosts = await runActorSync(
      actorId,
      {
        directUrls: [buildPlatformProfileUrl('instagram', handle)],
        resultsType: 'posts',
        resultsLimit: limit,
        addParentData: false
      },
      { timeoutSecs: 45, maxItems: limit }
    )
    return rawPosts
      .filter(p => p && (p.shortCode || p.url || p.caption))
      .map(p => mapRawInstagramPost(p, { matchedSource: source, matchedFrom: 'curated', creatorAvgViews: 0 }))
  }

  if (platform === 'tiktok') {
    const rawPosts = await runActorSync(
      actorId,
      {
        profiles: [handle],
        resultsPerPage: limit,
        shouldDownloadVideos: false,
        shouldDownloadCovers: false
      },
      { timeoutSecs: 45, maxItems: limit }
    )
    return rawPosts
      .filter(p => p && (p.id || p.webVideoUrl || p.text))
      .map(p => mapRawTikTokPost(p, { matchedSource: source, matchedFrom: 'curated', creatorAvgViews: 0 }))
  }

  if (platform === 'x') {
    const rawTweets = await runActorSync(
      actorId,
      {
        searchTerms: [`from:${handle}`],
        maxItems: limit,
        sort: 'Latest',
        tweetLanguage: 'en'
      },
      { timeoutSecs: 45, maxItems: limit }
    )
    return rawTweets
      .filter(t => t && (t.id || t.text || t.fullText))
      .map(t => mapRawTweet(t, { matchedSource: source, matchedFrom: 'curated', creatorAvgViews: 0 }))
  }

  if (platform === 'facebook') {
    const rawPosts = await runActorSync(
      actorId,
      {
        startUrls: [{ url: buildPlatformProfileUrl('facebook', handle) }],
        resultsLimit: limit
      },
      { timeoutSecs: 45, maxItems: limit }
    )
    return rawPosts
      .filter(p => p && (p.postId || p.url || p.text))
      .map(p => mapRawFacebookPost(p, { matchedSource: source, matchedFrom: 'curated', creatorAvgViews: 0 }))
  }

  throw new Error(`Unsupported platform: ${platform}`)
}

const crawlSourceFeed = async (source, platform, { limit = 14 } = {}) => {
  if (!isApifyConfigured()) {
    const err = new Error('APIFY_API_TOKEN is not configured in backend/.env. Add your Apify token to crawl live social feeds.')
    err.statusCode = 400
    throw err
  }

  if (!CRAWLABLE_PLATFORMS.includes(platform)) {
    const err = new Error(`Platform must be one of: ${CRAWLABLE_PLATFORMS.join(', ')}`)
    err.statusCode = 400
    throw err
  }

  const rawHandle = String(source.handles?.[platform] || '').trim()
  if (!rawHandle) {
    const err = new Error(`${source.name} does not have a ${platform} handle configured.`)
    err.statusCode = 400
    throw err
  }

  const safeLimit = Math.min(24, Math.max(6, Number(limit) || 14))
  const mappedItems = await crawlSinglePlatformRaw(source, platform, rawHandle, safeLimit)
  const effectiveHandle = String(source.handles?.[platform] || rawHandle).trim()

  if (mappedItems.length === 0) {
    let liveStatus = 'unverified'
    if (platform === 'youtube') {
      const ytCheck = await verifyOrResolveYouTubeHandle(effectiveHandle, source.name)
      liveStatus = ytCheck.status
      if (ytCheck.handle && ytCheck.handle.toLowerCase() !== cleanPlatformHandle('youtube', effectiveHandle).toLowerCase()) {
        await TrackedSource.updateOne(
          { _id: source._id },
          {
            $set: {
              'handles.youtube': ytCheck.handle,
              'handleStatus.youtube': 'verified',
              'handleStatus.lastVerifiedAt': new Date()
            }
          }
        )
        const err = new Error(
          `Auto-corrected ${source.name}'s YouTube handle from "${effectiveHandle}" to "@${ytCheck.handle}". Click Crawl Live Feed again to fetch posts.`
        )
        err.statusCode = 409
        throw err
      }
    } else if (platform === 'x') {
      liveStatus = await verifyXHandleLive(cleanPlatformHandle('x', effectiveHandle))
    } else if (platform === 'tiktok') {
      liveStatus = await verifyTikTokHandleLive(cleanPlatformHandle('tiktok', effectiveHandle))
    }

    if (liveStatus === 'invalid') {
      await TrackedSource.updateOne(
        { _id: source._id },
        {
          $set: {
            [`handleStatus.${platform}`]: 'invalid',
            'handleStatus.lastVerifiedAt': new Date()
          }
        }
      )
      const err = new Error(
        `Handle "@${effectiveHandle.replace(/^@+/, '')}" was not found on ${platform.toUpperCase()}. Click Edit or Auto-Verify on ${source.name} to fix the handle.`
      )
      err.statusCode = 422
      throw err
    }
  }

  const viewVals = mappedItems.map(i => Number(i.metrics?.views || 0)).filter(v => v > 0)
  const avgViews = viewVals.length
    ? Math.round(viewVals.reduce((sum, v) => sum + v, 0) / viewVals.length)
    : Number(source.baselineMetrics?.avgViews || 0)

  const engVals = mappedItems.map(i =>
    Number(i.metrics?.likes || 0) + Number(i.metrics?.comments || 0) + Number(i.metrics?.reposts || 0)
  )
  const avgEngagement = engVals.length
    ? Math.round(engVals.reduce((sum, v) => sum + v, 0) / engVals.length)
    : 0

  const enrichedItems = mappedItems.map(item => {
    const views = Number(item.metrics?.views || 0)
    return {
      ...item,
      creatorAvgViews: avgViews,
      outlierRatio: computeOutlierRatio(views, avgViews)
    }
  })

  const sourceSetFields = {
    'baselineMetrics.lastScrapedAt': new Date()
  }
  if (avgViews > 0) {
    sourceSetFields['baselineMetrics.avgViews'] = avgViews
  }
  if (mappedItems.length > 0) {
    sourceSetFields[`handleStatus.${platform}`] = 'verified'
    sourceSetFields['handleStatus.lastVerifiedAt'] = new Date()
  }
  await TrackedSource.updateOne({ _id: source._id }, { $set: sourceSetFields })

  const snapshot = await SourceFeedSnapshot.findOneAndUpdate(
    { sourceId: source._id, platform },
    {
      $set: {
        nicheId: source.nicheId || null,
        handle: rawHandle,
        avgViews,
        avgEngagement,
        items: enrichedItems,
        fetchedAt: new Date(),
        performanceAnalysis: {
          analyzedAt: null,
          provider: '',
          model: '',
          executiveSummary: '',
          whyViralSucceeded: [],
          whyFlopsUnderperformed: [],
          winningPatterns: [],
          avoidList: [],
          nextVideoIdeas: []
        }
      }
    },
    { upsert: true, new: true }
  ).lean()

  const ranked = rankFeedItems(snapshot.items)
  return {
    source,
    platform,
    availablePlatforms: getAvailablePlatforms(source),
    snapshot,
    ...ranked
  }
}

const getSourceFeed = async (source, platform = '') => {
  const availablePlatforms = getAvailablePlatforms(source)
  const snapshots = await SourceFeedSnapshot.find({ sourceId: source._id })
    .sort({ fetchedAt: -1 })
    .lean()

  const availableSet = new Set(availablePlatforms.map(p => p.platform))
  const cachedPlatforms = snapshots.map(s => s.platform).filter(p => availableSet.has(p))
  const targetPlatform = platform || cachedPlatforms[0] || availablePlatforms[0]?.platform || ''
  const snapshot = snapshots.find(s => s.platform === targetPlatform) || null
  const ranked = rankFeedItems(snapshot?.items || [])

  return {
    source,
    platform: targetPlatform,
    availablePlatforms,
    cachedPlatforms,
    snapshot,
    ...ranked
  }
}

const PERFORMANCE_ANALYSIS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'executiveSummary',
    'whyViralSucceeded',
    'whyFlopsUnderperformed',
    'winningPatterns',
    'avoidList',
    'nextVideoIdeas'
  ],
  properties: {
    executiveSummary: { type: 'string' },
    whyViralSucceeded: { type: 'array', items: { type: 'string' } },
    whyFlopsUnderperformed: { type: 'array', items: { type: 'string' } },
    winningPatterns: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['pattern', 'evidence', 'howToReplicate'],
        properties: {
          pattern: { type: 'string' },
          evidence: { type: 'string' },
          howToReplicate: { type: 'string' }
        }
      }
    },
    avoidList: { type: 'array', items: { type: 'string' } },
    nextVideoIdeas: { type: 'array', items: { type: 'string' } }
  }
}

const formatPostForPrompt = (item, idx) => {
  const m = item.metrics || {}
  return [
    `${idx + 1}. "${item.title || '(no title)'}"`,
    `   Metrics: ${m.views || 0} views | ${m.likes || 0} likes | ${m.comments || 0} comments | ${m.reposts || 0} shares | Outlier: ${item.outlierRatio || 0}x avg`,
    `   Type: ${item.mediaType || 'post'}${item.durationSec ? ` (${item.durationSec}s)` : ''}`,
    item.text && item.text !== item.title ? `   Caption: ${String(item.text).slice(0, 260)}` : ''
  ].filter(Boolean).join('\n')
}

const analyzeSourcePerformance = async (source, platform) => {
  const snapshot = await SourceFeedSnapshot.findOne({ sourceId: source._id, platform })
  if (!snapshot || !Array.isArray(snapshot.items) || snapshot.items.length < 2) {
    const err = new Error('Crawl at least 2 posts for this platform before running AI performance analysis.')
    err.statusCode = 400
    throw err
  }

  const { mostViral, leastViral, metricMode } = rankFeedItems(snapshot.items)

  const systemPrompt = `You are an elite viral content strategist and social media data analyst.
You are given a single creator/outlet's TOP VIRAL posts vs. their LEAST VIRAL / UNDERPERFORMING posts from the exact same account on the exact same platform.
Because the account and audience are identical, any performance gap comes down to: topic selection, hook/curiosity gap, emotional resonance, framing, format/length, or clarity.

Be concrete, specific, and cite actual titles/angles from the data provided. Never give generic advice like "post consistently" or "use good lighting".`

  const userPrompt = [
    `ACCOUNT: ${source.name} (${platform.toUpperCase()} @${snapshot.handle})`,
    `BASELINE AVERAGE: ${snapshot.avgViews ? `${snapshot.avgViews.toLocaleString()} avg views` : `${snapshot.avgEngagement.toLocaleString()} avg engagement`} (ranked by ${metricMode})`,
    '',
    '=== TOP PERFORMING / MOST VIRAL POSTS ===',
    mostViral.slice(0, 5).map(formatPostForPrompt).join('\n'),
    '',
    '=== LOWEST PERFORMING / UNDERPERFORMING POSTS ===',
    leastViral.slice(0, 5).map(formatPostForPrompt).join('\n'),
    '',
    'Compare both groups and return:',
    '- executiveSummary: 2-3 sharp sentences summarizing the biggest separator between their hits and flops.',
    '- whyViralSucceeded: 4-5 specific reasons the top posts broke out.',
    '- whyFlopsUnderperformed: 4-5 specific reasons the bottom posts stalled.',
    '- winningPatterns: 3-4 repeatable content patterns (with pattern name, evidence from the top posts, and howToReplicate).',
    '- avoidList: 3-4 specific pitfalls/angles to avoid based on the underperforming posts.',
    '- nextVideoIdeas: 4 concrete video concepts another creator in this niche can film right now using the winning patterns.'
  ].join('\n')

  const llmRes = await generateStructuredJson({
    systemPrompt,
    userPrompt,
    jsonSchema: PERFORMANCE_ANALYSIS_SCHEMA,
    schemaName: 'source_viral_vs_flop_analysis'
  })

  const analysis = {
    analyzedAt: new Date(),
    provider: llmRes.provider || '',
    model: llmRes.model || '',
    executiveSummary: String(llmRes.data.executiveSummary || '').trim(),
    whyViralSucceeded: (llmRes.data.whyViralSucceeded || []).map(s => String(s).trim()).filter(Boolean),
    whyFlopsUnderperformed: (llmRes.data.whyFlopsUnderperformed || []).map(s => String(s).trim()).filter(Boolean),
    winningPatterns: (llmRes.data.winningPatterns || []).map(p => ({
      pattern: String(p.pattern || '').trim(),
      evidence: String(p.evidence || '').trim(),
      howToReplicate: String(p.howToReplicate || '').trim()
    })).filter(p => p.pattern),
    avoidList: (llmRes.data.avoidList || []).map(s => String(s).trim()).filter(Boolean),
    nextVideoIdeas: (llmRes.data.nextVideoIdeas || []).map(s => String(s).trim()).filter(Boolean)
  }

  snapshot.performanceAnalysis = analysis
  await snapshot.save()

  return {
    platform,
    analysis,
    snapshot: snapshot.toObject()
  }
}

module.exports = {
  CRAWLABLE_PLATFORMS,
  getAvailablePlatforms,
  rankFeedItems,
  getSourceFeed,
  crawlSourceFeed,
  analyzeSourcePerformance
}
