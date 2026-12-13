const NicheProfile = require('../models/nicheProfileModel')
const TrackedSource = require('../models/trackedSourceModel')
const NicheDiscoveryCache = require('../models/nicheDiscoveryCacheModel')
const { generateStructuredJson } = require('../utils/llmClient')

const CACHE_TTL_MS = 60 * 24 * 60 * 60 * 1000 // 60 days

const normalizeNicheKey = (value = '') =>
  String(value || '')
    .toLowerCase()
    .replace(/&/g, ' ')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\b(and|the|niche|content|topics?)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

const cleanHandle = (value = '') =>
  String(value || '')
    .trim()
    .replace(/^https?:\/\/(www\.)?(x\.com|twitter\.com|instagram\.com|tiktok\.com|facebook\.com)\//i, '')
    .replace(/^@+/, '')
    .replace(/[/?#].*$/, '')
    .trim()

const cleanDomain = (value = '') =>
  String(value || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/\/.*$/, '')
    .toLowerCase()

const slugify = (value = '') =>
  String(value || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || `source-${Date.now()}`

const VALID_CATEGORIES = new Set(['publications', 'podcasts', 'culture', 'charts', 'cross_niche'])

const SOURCE_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'category', 'x', 'instagram', 'tiktok', 'facebook', 'youtube', 'domain', 'rssUrl', 'weight', 'isCrossNiche'],
  properties: {
    name: { type: 'string' },
    category: {
      type: 'string',
      enum: ['publications', 'podcasts', 'culture', 'charts', 'cross_niche']
    },
    x: { type: 'string' },
    instagram: { type: 'string' },
    tiktok: { type: 'string' },
    facebook: { type: 'string' },
    youtube: { type: 'string' },
    domain: { type: 'string' },
    rssUrl: { type: 'string' },
    weight: { type: 'number' },
    isCrossNiche: { type: 'boolean' }
  }
}

const DISCOVERY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['keywords', 'angleQueryTerms', 'producerPersona', 'suggestedIdentityTags', 'sources'],
  properties: {
    keywords: {
      type: 'array',
      items: { type: 'string' }
    },
    angleQueryTerms: {
      type: 'array',
      items: { type: 'string' }
    },
    producerPersona: { type: 'string' },
    suggestedIdentityTags: {
      type: 'array',
      items: { type: 'string' }
    },
    sources: {
      type: 'array',
      items: SOURCE_ITEM_SCHEMA
    }
  }
}

const CREATORS_BATCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['sources'],
  properties: {
    sources: {
      type: 'array',
      items: SOURCE_ITEM_SCHEMA
    }
  }
}

const SYSTEM_PROMPT_BATCH_1 = `You are a senior social media research strategist and creator-economy analyst.
Given any niche or topic, you curate Batch 1 (Editorial, Podcasts & Data) of a high-signal list of REAL, well-known, authoritative media outlets, podcasts, shows, and data/event pages in that niche.

RULES:
1. Return ONLY real, verifiable outlets, publications, podcasts, shows, and data/event pages—NEVER invent fake handles or placeholder domains.
2. Provide 32 to 36 distinct sources balanced across:
   - publications (14-16): top blogs, magazines, newsletters, and trade sites with clean domain (e.g. "techcrunch.com") and active social handles
   - podcasts (10-12): top YouTube shows, video podcasts, and interview channels in this niche
   - charts (6-8): data, analytics, stats, rankings, leaderboards, or major event/conference pages
3. For handles (x, instagram, tiktok, facebook), return ONLY the username without "@" or URLs. Leave empty string "" if unknown.
4. For youtube, return the channel name or @handle. For domain, return bare domain like "espn.com". For rssUrl, leave "" unless you are certain of the exact feed URL.
5. angleQueryTerms should be 10-15 compelling editorial angle keywords that surface high-interest stories in this niche (e.g. breakthrough, launch, case study, mistake, comparison, trend, strategy, controversy, breakdown).
6. producerPersona should be a crisp 1-sentence editorial persona tailored to this niche (e.g., "You are a sharp, disciplined Tech & AI investigative video producer.").`

const SYSTEM_PROMPT_BATCH_2 = `You are a senior social media research strategist and viral creator-economy analyst.
Given any niche or topic, you curate Batch 2 (Individual Creators, Commentary Pages & Cross-Niche Format Inspiration) of REAL, active, high-performing social media accounts on TikTok, Instagram, X, YouTube, and Facebook.

RULES:
1. Return ONLY real, verifiable creators, commentators, analysts, and viral pages—NEVER invent fake handles or placeholder domains.
2. Provide 32 to 36 distinct sources balanced across:
   - culture (22-26): top individual creators, educators, viral commentary accounts, breaking-news X/IG/TikTok/YouTube creators in this niche (do NOT repeat mainstream trade magazines or major news websites)
   - cross_niche (8-10): high-retention storytelling, documentary, or short-form viral format inspiration accounts from adjacent or broad niches (set isCrossNiche: true, category: "cross_niche")
3. Prioritize accounts with active TikTok, Instagram, YouTube, and X handles so creators can inspect their short-form and long-form feeds.
4. For handles (x, instagram, tiktok, facebook), return ONLY the username without "@" or URLs. Leave empty string "" if unknown.
5. For youtube, return the channel name or @handle. Leave domain and rssUrl as "" if not applicable.`

const sanitizeRawSources = (rawSources = []) => {
  const cleaned = []
  const seenNames = new Set()

  for (const raw of rawSources) {
    const name = String(raw.name || '').trim()
    if (!name) continue
    const nameKey = name.toLowerCase()
    if (seenNames.has(nameKey)) continue

    const handles = raw.handles
      ? {
          x: cleanHandle(raw.handles.x),
          instagram: cleanHandle(raw.handles.instagram),
          tiktok: cleanHandle(raw.handles.tiktok),
          facebook: cleanHandle(raw.handles.facebook),
          youtube: String(raw.handles.youtube || '').trim(),
          domain: cleanDomain(raw.handles.domain),
          rssUrl: /^https?:\/\//i.test(String(raw.handles.rssUrl || '').trim()) ? String(raw.handles.rssUrl).trim() : ''
        }
      : {
          x: cleanHandle(raw.x),
          instagram: cleanHandle(raw.instagram),
          tiktok: cleanHandle(raw.tiktok),
          facebook: cleanHandle(raw.facebook),
          youtube: String(raw.youtube || '').trim(),
          domain: cleanDomain(raw.domain),
          rssUrl: /^https?:\/\//i.test(String(raw.rssUrl || '').trim()) ? String(raw.rssUrl).trim() : ''
        }

    if (!Object.values(handles).some(Boolean)) continue
    seenNames.add(nameKey)

    const category = VALID_CATEGORIES.has(raw.category) ? raw.category : 'culture'
    const weight = Math.min(2.0, Math.max(0.5, Number(raw.weight) || 1.1))

    cleaned.push({
      name,
      category,
      handles,
      weight,
      isCrossNiche: Boolean(raw.isCrossNiche) || category === 'cross_niche'
    })
  }

  return cleaned
}

const findCachedDiscovery = async (normalizedKey, excludeNicheId = null, minSources = 45) => {
  if (!normalizedKey) return null

  const now = new Date()
  const cached = await NicheDiscoveryCache.findOne({
    normalizedKey,
    $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }]
  })

  if (cached && Array.isArray(cached.sources) && cached.sources.length >= minSources) {
    await NicheDiscoveryCache.updateOne(
      { _id: cached._id },
      { $inc: { hitCount: 1 }, $set: { lastUsedAt: now } }
    )
    return {
      keywords: cached.keywords || [],
      angleQueryTerms: cached.angleQueryTerms || [],
      producerPersona: cached.producerPersona || '',
      suggestedIdentityTags: cached.suggestedIdentityTags || [],
      sources: cached.sources,
      provider: cached.provider || 'cache',
      model: cached.model || 'mongodb-cache'
    }
  }

  // Fallback: reuse sources from any previously created NicheProfile with the same normalized name
  const existingNiches = await NicheProfile.find({
    isActive: true,
    ...(excludeNicheId ? { _id: { $ne: excludeNicheId } } : {})
  }).lean()

  const matchedNiche = existingNiches.find(n => normalizeNicheKey(n.name) === normalizedKey)
  if (!matchedNiche) return null

  const existingSources = await TrackedSource.find({
    nicheId: matchedNiche._id,
    isCustom: { $ne: true }
  }).lean()

  if (existingSources.length < minSources) return null

  const cleanedSources = sanitizeRawSources(existingSources)
  if (cleanedSources.length < minSources) return null

  const payload = {
    keywords: matchedNiche.keywords || [],
    angleQueryTerms: matchedNiche.angleQueryTerms || [],
    producerPersona: matchedNiche.producerPersona || '',
    suggestedIdentityTags: matchedNiche.creatorContext?.targetIdentityTags || [],
    sources: cleanedSources,
    provider: 'cache',
    model: 'mongodb-niche-reuse'
  }

  // Warm NicheDiscoveryCache for future lookups
  await NicheDiscoveryCache.findOneAndUpdate(
    { normalizedKey },
    {
      $set: {
        canonicalName: matchedNiche.name,
        keywords: payload.keywords,
        angleQueryTerms: payload.angleQueryTerms,
        producerPersona: payload.producerPersona,
        suggestedIdentityTags: payload.suggestedIdentityTags,
        sources: cleanedSources,
        provider: payload.provider,
        model: payload.model,
        lastUsedAt: now,
        expiresAt: new Date(Date.now() + CACHE_TTL_MS)
      },
      $inc: { hitCount: 1 }
    },
    { upsert: true }
  )

  return payload
}

const discoverAndSeedNicheSources = async (niche, { targetCount = 60, forceRefresh = false, userId = null } = {}) => {
  await TrackedSource.ensurePerUserSourceIndex()
  const ownerUserId = userId || niche.userId || null
  const normalizedKey = normalizeNicheKey(niche.name)
  const minCachedSources = Math.max(5, Math.min(45, Math.floor(targetCount * 0.75)))
  let discoveryData = null
  let provider = ''
  let model = ''
  let fromCache = false

  if (!forceRefresh && normalizedKey) {
    const cached = await findCachedDiscovery(normalizedKey, niche._id, minCachedSources)
    if (cached) {
      discoveryData = cached
      provider = cached.provider
      model = cached.model
      fromCache = true
    }
  }

  if (!discoveryData) {
    const batch1Target = Math.max(20, Math.ceil(targetCount / 2) + 2)
    const batch2Target = Math.max(20, Math.ceil(targetCount / 2) + 2)

    const sharedContext = [
      `NICHE NAME: ${niche.name}`,
      niche.description ? `DESCRIPTION: ${niche.description}` : '',
      Array.isArray(niche.keywords) && niche.keywords.length
        ? `SEED KEYWORDS: ${niche.keywords.join(', ')}`
        : ''
    ].filter(Boolean).join('\n')

    const batch1Prompt = `${sharedContext}\nTARGET COUNT: ${batch1Target} real publications, podcasts, and data/event sources.`
    const batch2Prompt = `${sharedContext}\nTARGET COUNT: ${batch2Target} real individual creators, viral commentary pages, and cross-niche format inspiration accounts.`

    const [batch1Res, batch2Settled] = await Promise.all([
      generateStructuredJson({
        systemPrompt: SYSTEM_PROMPT_BATCH_1,
        userPrompt: batch1Prompt,
        jsonSchema: DISCOVERY_SCHEMA,
        schemaName: 'niche_source_discovery_editorial'
      }),
      targetCount >= 35
        ? generateStructuredJson({
            systemPrompt: SYSTEM_PROMPT_BATCH_2,
            userPrompt: batch2Prompt,
            jsonSchema: CREATORS_BATCH_SCHEMA,
            schemaName: 'niche_source_discovery_creators'
          }).catch(() => null)
        : Promise.resolve(null)
    ])

    provider = batch1Res.provider
    model = batch1Res.model
    const rawCombined = [
      ...(batch1Res.data.sources || []),
      ...(batch2Settled?.data?.sources || [])
    ]
    const cleanedSources = sanitizeRawSources(rawCombined)

    discoveryData = {
      keywords: (batch1Res.data.keywords || []).map(k => String(k).trim()).filter(Boolean).slice(0, 12),
      angleQueryTerms: (batch1Res.data.angleQueryTerms || []).map(k => String(k).trim()).filter(Boolean).slice(0, 18),
      producerPersona: String(batch1Res.data.producerPersona || '').trim(),
      suggestedIdentityTags: (batch1Res.data.suggestedIdentityTags || []).map(t => String(t).trim()).filter(Boolean).slice(0, 8),
      sources: cleanedSources
    }

    if (normalizedKey && cleanedSources.length > 0) {
      await NicheDiscoveryCache.findOneAndUpdate(
        { normalizedKey },
        {
          $set: {
            canonicalName: niche.name,
            keywords: discoveryData.keywords,
            angleQueryTerms: discoveryData.angleQueryTerms,
            producerPersona: discoveryData.producerPersona,
            suggestedIdentityTags: discoveryData.suggestedIdentityTags,
            sources: cleanedSources,
            provider,
            model,
            lastUsedAt: new Date(),
            expiresAt: new Date(Date.now() + CACHE_TTL_MS)
          },
          $setOnInsert: { hitCount: 0 }
        },
        { upsert: true }
      )
    }
  }

  // Enrich niche defaults where empty
  let nicheUpdated = false
  if ((!niche.keywords || niche.keywords.length === 0) && discoveryData.keywords.length) {
    niche.keywords = discoveryData.keywords
    nicheUpdated = true
  }
  if ((!niche.angleQueryTerms || niche.angleQueryTerms.length === 0) && discoveryData.angleQueryTerms.length) {
    niche.angleQueryTerms = discoveryData.angleQueryTerms
    nicheUpdated = true
  }
  if (!niche.producerPersona && discoveryData.producerPersona) {
    niche.producerPersona = discoveryData.producerPersona
    nicheUpdated = true
  }
  if ((!niche.creatorContext?.targetIdentityTags || niche.creatorContext.targetIdentityTags.length === 0) && discoveryData.suggestedIdentityTags.length) {
    niche.creatorContext = {
      ...(niche.creatorContext?.toObject ? niche.creatorContext.toObject() : niche.creatorContext || {}),
      targetIdentityTags: discoveryData.suggestedIdentityTags
    }
    nicheUpdated = true
  }
  if (nicheUpdated) {
    await niche.save()
  }

  let inserted = 0
  let existing = 0
  const seenSlugs = new Set()

  for (const src of (discoveryData.sources || [])) {
    let slug = slugify(src.name)
    if (seenSlugs.has(slug)) {
      slug = `${slug}-${seenSlugs.size + 1}`
    }
    seenSlugs.add(slug)

    const res = await TrackedSource.updateOne(
      { userId: ownerUserId, nicheId: niche._id, slug },
      {
        $setOnInsert: {
          userId: ownerUserId,
          nicheId: niche._id,
          name: src.name,
          slug,
          category: src.category,
          handles: src.handles,
          weight: src.weight,
          isCrossNiche: src.isCrossNiche,
          isCustom: false,
          isActive: true
        }
      },
      { upsert: true }
    )

    if (res.upsertedCount > 0) inserted += 1
    else existing += 1
  }

  return {
    provider,
    model,
    fromCache,
    inserted,
    existing,
    totalDiscovered: inserted + existing
  }
}

module.exports = { discoverAndSeedNicheSources, normalizeNicheKey }
