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
  verifyTikTokHandleLive,
  verifyAndResolveHandles
} = require('../utils/handleValidator')
const { isSuspectedSquatterOrParody } = require('./apifyHandleResolver')
const { upsertVerifiedAccount } = require('./verifiedAccountService')

const CRAWLABLE_PLATFORMS = ['instagram', 'tiktok', 'x', 'youtube', 'facebook']
const HIGH_TRUST_PROVENANCES = new Set(['wikidata', 'website', 'manual', 'youtube_links', 'link_in_bio'])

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

const extractProfileMetaFromRaw = (platform, rawFirst = {}) => {
  if (!rawFirst || typeof rawFirst !== 'object') return null

  if (platform === 'instagram') {
    return {
      actualHandle: cleanPlatformHandle('instagram', rawFirst.ownerUsername || rawFirst.username || ''),
      displayName: String(rawFirst.ownerFullName || rawFirst.fullName || '').trim(),
      bio: String(rawFirst.biography || rawFirst.bio || '').trim(),
      followersCount: Number(rawFirst.ownerFollowersCount || rawFirst.followersCount || 0),
      verified: Boolean(rawFirst.isVerified || rawFirst.verified)
    }
  }

  if (platform === 'tiktok') {
    const author = rawFirst.authorMeta || rawFirst.author || {}
    return {
      actualHandle: cleanPlatformHandle('tiktok', author.name || author.uniqueId || ''),
      displayName: String(author.nickName || author.nickname || '').trim(),
      bio: String(author.signature || '').trim(),
      followersCount: Number(author.fans || rawFirst.authorStats?.followerCount || 0),
      verified: Boolean(author.verified)
    }
  }

  if (platform === 'x') {
    const author = rawFirst.author || {}
    return {
      actualHandle: cleanPlatformHandle('x', author.userName || author.screen_name || rawFirst.username || ''),
      displayName: String(author.name || '').trim(),
      bio: String(author.description || '').trim(),
      followersCount: Number(author.followers || author.followersCount || 0),
      verified: Boolean(author.isBlueVerified || author.isVerified || author.verified)
    }
  }

  if (platform === 'youtube') {
    return {
      actualHandle: cleanPlatformHandle('youtube', rawFirst.channelUsername || rawFirst.channelUrl || ''),
      displayName: String(rawFirst.channelName || rawFirst.channelTitle || '').trim(),
      bio: String(rawFirst.channelDescription || '').trim(),
      followersCount: Number(rawFirst.numberOfSubscribers || 0),
      verified: Boolean(rawFirst.isChannelVerified)
    }
  }

  if (platform === 'facebook') {
    return {
      actualHandle: cleanPlatformHandle('facebook', rawFirst.pageName || rawFirst.facebookUrl || ''),
      displayName: String(rawFirst.pageName || rawFirst.user?.name || '').trim(),
      bio: '',
      followersCount: Number(rawFirst.likesCount || rawFirst.followersCount || 0),
      verified: Boolean(rawFirst.isVerified)
    }
  }

  return null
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
    const validRaw = rawVideos.filter(v => v && (v.id || v.url || v.title))
    return {
      items: validRaw.map(v => mapRawYouTubeVideo(v, { matchedSource: source, matchedFrom: 'curated', creatorAvgViews: 0 })),
      profileMeta: extractProfileMetaFromRaw('youtube', validRaw[0])
    }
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
    const validRaw = rawPosts.filter(p => p && (p.shortCode || p.url || p.caption))
    return {
      items: validRaw.map(p => mapRawInstagramPost(p, { matchedSource: source, matchedFrom: 'curated', creatorAvgViews: 0 })),
      profileMeta: extractProfileMetaFromRaw('instagram', validRaw[0])
    }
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
    const validRaw = rawPosts.filter(p => p && (p.id || p.webVideoUrl || p.text))
    return {
      items: validRaw.map(p => mapRawTikTokPost(p, { matchedSource: source, matchedFrom: 'curated', creatorAvgViews: 0 })),
      profileMeta: extractProfileMetaFromRaw('tiktok', validRaw[0])
    }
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
    const validRaw = rawTweets.filter(t => t && (t.id || t.text || t.fullText))
    return {
      items: validRaw.map(t => mapRawTweet(t, { matchedSource: source, matchedFrom: 'curated', creatorAvgViews: 0 })),
      profileMeta: extractProfileMetaFromRaw('x', validRaw[0])
    }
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
    const validRaw = rawPosts.filter(p => p && (p.postId || p.url || p.text))
    return {
      items: validRaw.map(p => mapRawFacebookPost(p, { matchedSource: source, matchedFrom: 'curated', creatorAvgViews: 0 })),
      profileMeta: extractProfileMetaFromRaw('facebook', validRaw[0])
    }
  }

  throw new Error(`Unsupported platform: ${platform}`)
}

/**
 * Attempts to self-heal a broken, 0-post, or squatter/parody handle using the
 * 6-tier deterministic waterfall (Registry -> Wikidata -> Website -> YouTube Links -> Apify Search).
 */
const attemptSelfHealSourceHandle = async (source, platform, badHandle) => {
  const cleanBad = cleanPlatformHandle(platform, badHandle)
  const candidateHandles = {
    ...(source.handles || {}),
    [platform]: '' // clear bad handle so waterfall discovers true canonical handle
  }

  const resolved = await verifyAndResolveHandles(candidateHandles, {
    sourceName: source.name,
    category: source.category,
    verifyNetwork: true,
    preferWebsiteLinks: true,
    useRegistry: false, // bypass cache in case old handle was stale
    useWikidata: true,
    useYouTubeLinks: true,
    useApifySearch: true,
    strictDropUnverified: true,
    persistToRegistry: true,
    isCustom: Boolean(source.isCustom)
  })

  const nextHandle = String(resolved.handles?.[platform] || '').trim()
  if (
    nextHandle &&
    resolved.handleStatus?.[platform] === 'verified' &&
    nextHandle.toLowerCase() !== cleanBad.toLowerCase()
  ) {
    const mergedHandles = { ...(source.handles || {}) }
    const mergedStatus = { ...(source.handleStatus || {}), lastVerifiedAt: new Date() }
    const mergedProv = { ...(source.handleProvenance || {}) }

    mergedHandles[platform] = nextHandle
    mergedStatus[platform] = 'verified'
    mergedProv[platform] = resolved.handleProvenance?.[platform] || 'wikidata'

    // Bonus: fill any empty sibling handles discovered during the waterfall
    for (const sib of CRAWLABLE_PLATFORMS) {
      if (!mergedHandles[sib] && resolved.handles?.[sib] && resolved.handleStatus?.[sib] === 'verified') {
        mergedHandles[sib] = resolved.handles[sib]
        mergedStatus[sib] = 'verified'
        mergedProv[sib] = resolved.handleProvenance?.[sib] || ''
      }
    }
    if (!mergedHandles.domain && resolved.handles?.domain) {
      mergedHandles.domain = resolved.handles.domain
      mergedProv.domain = resolved.handleProvenance?.domain || ''
    }

    if (source._id) {
      await TrackedSource.updateOne(
        { _id: source._id },
        {
          $set: {
            handles: mergedHandles,
            handleStatus: mergedStatus,
            handleProvenance: mergedProv,
            ...(resolved.wikidataId ? { wikidataId: resolved.wikidataId } : {})
          }
        }
      )
    }

    source.handles = mergedHandles
    source.handleStatus = mergedStatus
    source.handleProvenance = mergedProv
    if (resolved.wikidataId) source.wikidataId = resolved.wikidataId

    return {
      healed: true,
      from: cleanBad || badHandle,
      to: nextHandle,
      provenance: mergedProv[platform]
    }
  }

  return { healed: false }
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
  let { items: mappedItems, profileMeta } = await crawlSinglePlatformRaw(source, platform, rawHandle, safeLimit)
  let effectiveHandle = String(source.handles?.[platform] || rawHandle).trim()
  let healedHandle = null

  // Anti-squatter / Anti-parody check on crawled feed (skipped if handle came from high-trust Wikidata/Website/Manual)
  const existingProv = String(source.handleProvenance?.[platform] || '').trim()
  let squatterFlag = { suspect: false, reason: '' }
  if (mappedItems.length > 0 && profileMeta && !HIGH_TRUST_PROVENANCES.has(existingProv)) {
    squatterFlag = isSuspectedSquatterOrParody({
      sourceName: source.name,
      isCustom: Boolean(source.isCustom),
      handle: profileMeta.actualHandle || effectiveHandle,
      displayName: profileMeta.displayName,
      bio: profileMeta.bio,
      followersCount: profileMeta.followersCount,
      verified: profileMeta.verified
    })
  }

  // Trigger Self-Healing Waterfall if 0 posts returned OR handle appears to be a fan/parody/squatter account
  if (mappedItems.length === 0 || squatterFlag.suspect) {
    const healRes = await attemptSelfHealSourceHandle(source, platform, effectiveHandle)
    if (healRes.healed) {
      healedHandle = {
        from: healRes.from,
        to: healRes.to,
        provenance: healRes.provenance
      }
      effectiveHandle = healRes.to
      const retryCrawl = await crawlSinglePlatformRaw(source, platform, effectiveHandle, safeLimit)
      mappedItems = retryCrawl.items
      profileMeta = retryCrawl.profileMeta
      squatterFlag = { suspect: false, reason: '' }
    } else if (squatterFlag.suspect) {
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
        `Handle "@${effectiveHandle.replace(/^@+/, '')}" on ${platform.toUpperCase()} was rejected: ${squatterFlag.reason}. Click Edit on ${source.name} to set their official handle.`
      )
      err.statusCode = 422
      throw err
    } else {
      // 0 posts and no alternative handle found — run live existence check to distinguish empty feed vs 404 handle
      let liveStatus = 'unverified'
      if (platform === 'youtube') {
        const ytCheck = await verifyOrResolveYouTubeHandle(effectiveHandle, source.name)
        liveStatus = ytCheck.status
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
          `Handle "@${effectiveHandle.replace(/^@+/, '')}" was not found on ${platform.toUpperCase()}. Click Edit or Auto-Find Handles on ${source.name} to fix it.`
        )
        err.statusCode = 422
        throw err
      }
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
  if (profileMeta?.followersCount > 0) {
    sourceSetFields['baselineMetrics.followerCount'] = Math.round(profileMeta.followersCount)
  }
  if (mappedItems.length > 0) {
    sourceSetFields[`handleStatus.${platform}`] = 'verified'
    sourceSetFields['handleStatus.lastVerifiedAt'] = new Date()
    if (!source.handleProvenance?.[platform]) {
      sourceSetFields[`handleProvenance.${platform}`] = 'apify_crawl'
    }

    // Organically enrich the global VerifiedAccount registry from confirmed crawl
    upsertVerifiedAccount({
      name: source.name,
      wikidataId: source.wikidataId || '',
      handles: {
        [platform]: cleanPlatformHandle(platform, effectiveHandle) || effectiveHandle,
        ...(source.handles?.domain ? { domain: source.handles.domain } : {})
      },
      handleProvenance: {
        [platform]: source.handleProvenance?.[platform] || 'apify_crawl',
        ...(source.handles?.domain ? { domain: source.handleProvenance?.domain || 'website' } : {})
      },
      followerCounts: {
        [platform]: profileMeta?.followersCount || 0
      }
    }).catch(() => {})
  }
  await TrackedSource.updateOne({ _id: source._id }, { $set: sourceSetFields })

  const snapshot = await SourceFeedSnapshot.findOneAndUpdate(
    { sourceId: source._id, platform },
    {
      $set: {
        nicheId: source.nicheId || null,
        handle: effectiveHandle,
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
    healedHandle,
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
