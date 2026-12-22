const NicheProfile = require('../models/nicheProfileModel')
const TrackedSource = require('../models/trackedSourceModel')
const NicheDiscoveryCache = require('../models/nicheDiscoveryCacheModel')
const { generateStructuredJson } = require('../utils/llmClient')
const {
  cleanDomain,
  cleanPlatformHandle,
  verifyAndResolveHandles,
  mapWithConcurrency
} = require('../utils/handleValidator')

const CACHE_TTL_MS = 60 * 24 * 60 * 60 * 1000 // 60 days
const CURRENT_VERIFIED_VERSION = 3

const normalizeNicheKey = (value = '') =>
  String(value || '')
    .toLowerCase()
    .replace(/&/g, ' ')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\b(and|the|niche|content|topics?)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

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
  required: ['name', 'aliases', 'category', 'x', 'instagram', 'tiktok', 'facebook', 'youtube', 'domain', 'rssUrl', 'weight', 'isCrossNiche'],
  properties: {
    name: { type: 'string' },
    aliases: {
      type: 'array',
      items: { type: 'string' }
    },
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

ENTITY-FIRST DISCOVERY RULES:
1. Return ONLY real, notable, verifiable outlets, publications, podcasts, shows, and data/event organizations. Use each entity's exact canonical name (as it appears on Wikipedia, its official website, or YouTube) and include 1-2 common abbreviations, host names, or alternate names in "aliases" (e.g. name: "HotNewHipHop", aliases: ["HNHH"]).
2. Provide 32 to 36 distinct entities balanced across:
   - publications (14-16): top blogs, magazines, newsletters, and trade sites with their exact bare website domain (e.g. "techcrunch.com")
   - podcasts (10-12): top YouTube shows, video podcasts, and interview channels in this niche
   - charts (6-8): data, analytics, stats, rankings, leaderboards, or major event/conference organizations
3. HANDLE FIELDS ARE OPTIONAL HINTS ONLY: Our backend deterministically resolves handles via Wikipedia/Wikidata, official website JSON-LD/links, and YouTube channel links, and STRICTLY DROPS any unverified guess.
   - NEVER guess or copy the same username across X, Instagram, TikTok, and Facebook.
   - If you are not 100% certain of a platform's exact handle, output empty string "" so our deterministic resolver fills it cleanly.
4. Where you provide known handle hints (x, instagram, tiktok, facebook), output ONLY the username without "@" or URLs (X <= 15 chars). For youtube, output ONLY the exact YouTube @handle slug without "@" or spaces (or "" to let our resolver look up the entity by name).
5. For domain, return the bare official domain like "espn.com" (or "" if none). For rssUrl, leave "" unless certain of the exact feed URL.
6. angleQueryTerms should be 10-15 compelling editorial angle keywords that surface high-interest stories in this niche.
7. producerPersona should be a crisp 1-sentence editorial persona tailored to this niche.`

const SYSTEM_PROMPT_BATCH_2 = `You are a senior social media research strategist and viral creator-economy analyst.
Given any niche or topic, you curate Batch 2 (Individual Creators, Commentary Pages & Cross-Niche Format Inspiration) of REAL, notable, high-performing creators and social pages on YouTube, TikTok, Instagram, X, and Facebook.

ENTITY-FIRST DISCOVERY RULES:
1. Return ONLY real, verifiable creators, commentators, educators, analysts, and viral pages. Put their exact canonical public name or channel brand in "name", and put stage names / acronyms / real-name equivalents in "aliases" (e.g. name: "Marques Brownlee", aliases: ["MKBHD"]).
2. Provide 32 to 36 distinct entities balanced across:
   - culture (22-26): top individual creators, educators, viral commentary accounts, and breaking-news creators in this niche (do NOT repeat mainstream trade magazines from Batch 1)
   - cross_niche (8-10): high-retention storytelling, documentary, or short-form viral format inspiration creators from adjacent or broad niches (set isCrossNiche: true, category: "cross_niche")
3. HANDLE FIELDS ARE OPTIONAL HINTS ONLY: Our backend deterministically resolves & verifies handles via Wikipedia/Wikidata, YouTube channel external links, Link-in-Bio, and official websites, and STRICTLY DROPS any unverified guess.
   - NEVER guess or assume a creator uses the same handle across TikTok, Instagram, YouTube, and X.
   - Leave empty string "" on any platform you are not 100% certain about.
4. Where you provide known handle hints, output ONLY the username without "@" or URLs (X <= 15 chars; YouTube @handle without spaces). Leave domain and rssUrl as "" unless the creator has a known official website.`

const sanitizeRawSources = (rawSources = []) => {
  const cleaned = []
  const seenNames = new Set()

  for (const raw of rawSources) {
    const name = String(raw.name || '').trim()
    if (!name) continue
    const nameKey = name.toLowerCase()
    if (seenNames.has(nameKey)) continue
    seenNames.add(nameKey)

    const srcHandles = raw.handles || raw
    const handles = {
      x: cleanPlatformHandle('x', srcHandles.x),
      instagram: cleanPlatformHandle('instagram', srcHandles.instagram),
      tiktok: cleanPlatformHandle('tiktok', srcHandles.tiktok),
      facebook: cleanPlatformHandle('facebook', srcHandles.facebook),
      youtube: cleanPlatformHandle('youtube', srcHandles.youtube, { allowYoutubeDisplayName: true }),
      domain: cleanDomain(srcHandles.domain),
      rssUrl: /^https?:\/\//i.test(String(srcHandles.rssUrl || '').trim()) ? String(srcHandles.rssUrl).trim() : ''
    }

    const aliases = Array.isArray(raw.aliases)
      ? raw.aliases.map(a => String(a || '').trim()).filter(Boolean).slice(0, 5)
      : []

    const category = VALID_CATEGORIES.has(raw.category) ? raw.category : 'culture'
    const weight = Math.min(2.0, Math.max(0.5, Number(raw.weight) || 1.1))

    // Entity-first: keep the entity even if all LLM handle hints are empty so Wikidata/YouTube can resolve it
    cleaned.push({
      name,
      aliases,
      category,
      handles,
      handleStatus: raw.handleStatus || undefined,
      handleProvenance: raw.handleProvenance || undefined,
      wikidataId: raw.wikidataId || '',
      weight,
      isCrossNiche: Boolean(raw.isCrossNiche) || category === 'cross_niche'
    })
  }

  return cleaned
}

/**
 * Deterministically resolves & verifies a batch of discovered entities at $0 Apify cost,
 * strictly dropping any uncorroborated LLM handle guesses.
 */
const verifyDiscoveredSourcesBatch = async (sources = [], { nicheKeywords = [] } = {}) => {
  if (!sources.length) return []

  const verified = await mapWithConcurrency(sources, 8, async (src) => {
    try {
      const resolved = await Promise.race([
        verifyAndResolveHandles(src.handles, {
          sourceName: src.name,
          aliases: src.aliases || [],
          category: src.category,
          nicheKeywords,
          verifyNetwork: true,
          preferWebsiteLinks: true,
          useRegistry: true,
          useWikidata: true,
          useYouTubeLinks: true,
          useApifySearch: false, // $0 bulk discovery rule
          strictDropUnverified: true, // Strictly prune uncorroborated LLM handle guesses
          persistToRegistry: true,
          isCustom: false
        }),
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                // On network timeout, never leak unverified LLM social handle guesses
                handles: {
                  x: '',
                  instagram: '',
                  tiktok: '',
                  facebook: '',
                  youtube: '',
                  domain: cleanDomain(src.handles?.domain),
                  rssUrl: src.handles?.rssUrl || ''
                },
                handleStatus: {
                  x: 'unverified',
                  instagram: 'unverified',
                  tiktok: 'unverified',
                  facebook: 'unverified',
                  youtube: 'unverified',
                  lastVerifiedAt: null
                },
                handleProvenance: {
                  x: '',
                  instagram: '',
                  tiktok: '',
                  facebook: '',
                  youtube: '',
                  domain: src.handles?.domain ? 'hint' : ''
                },
                wikidataId: ''
              }),
            11500
          )
        )
      ])

      const finalHandles = resolved.handles || {}
      if (!Object.values(finalHandles).some(Boolean)) {
        return null
      }

      return {
        name: src.name,
        category: src.category,
        handles: finalHandles,
        handleStatus: resolved.handleStatus,
        handleProvenance: resolved.handleProvenance,
        wikidataId: resolved.wikidataId || '',
        weight: src.weight,
        isCrossNiche: src.isCrossNiche
      }
    } catch {
      // Never fall back to raw unverified LLM social handle guesses on error
      const safeDomain = cleanDomain(src.handles?.domain)
      if (!safeDomain && !src.handles?.rssUrl) return null
      return {
        name: src.name,
        category: src.category,
        handles: {
          x: '',
          instagram: '',
          tiktok: '',
          facebook: '',
          youtube: '',
          domain: safeDomain,
          rssUrl: src.handles?.rssUrl || ''
        },
        handleStatus: {
          x: 'unverified',
          instagram: 'unverified',
          tiktok: 'unverified',
          facebook: 'unverified',
          youtube: 'unverified',
          lastVerifiedAt: null
        },
        handleProvenance: {
          x: '',
          instagram: '',
          tiktok: '',
          facebook: '',
          youtube: '',
          domain: safeDomain ? 'hint' : ''
        },
        wikidataId: '',
        weight: src.weight,
        isCrossNiche: src.isCrossNiche
      }
    }
  })

  return verified.filter(Boolean)
}

const findCachedDiscovery = async (normalizedKey, excludeNicheId = null, minSources = 40) => {
  if (!normalizedKey) return null

  const now = new Date()
  const cached = await NicheDiscoveryCache.findOne({
    normalizedKey,
    $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }]
  })

  if (cached && Array.isArray(cached.sources) && cached.sources.length >= minSources) {
    if ((cached.verifiedVersion || 0) >= CURRENT_VERIFIED_VERSION) {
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

    // Upgrade legacy v2 cached sources through the strict v3 Wikidata/Website/YouTube pipeline
    const upgradedSources = await verifyDiscoveredSourcesBatch(sanitizeRawSources(cached.sources), {
      nicheKeywords: cached.keywords || []
    })
    if (upgradedSources.length >= minSources) {
      await NicheDiscoveryCache.updateOne(
        { _id: cached._id },
        {
          $set: {
            sources: upgradedSources,
            verifiedVersion: CURRENT_VERIFIED_VERSION,
            lastUsedAt: now
          },
          $inc: { hitCount: 1 }
        }
      )
      return {
        keywords: cached.keywords || [],
        angleQueryTerms: cached.angleQueryTerms || [],
        producerPersona: cached.producerPersona || '',
        suggestedIdentityTags: cached.suggestedIdentityTags || [],
        sources: upgradedSources,
        provider: cached.provider || 'cache',
        model: 'mongodb-cache-v3-upgraded'
      }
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

  const cleanedSources = await verifyDiscoveredSourcesBatch(sanitizeRawSources(existingSources), {
    nicheKeywords: matchedNiche.keywords || []
  })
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
        verifiedVersion: CURRENT_VERIFIED_VERSION,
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
  const minCachedSources = Math.max(5, Math.min(40, Math.floor(targetCount * 0.65)))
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
    const batch1Target = Math.max(22, Math.ceil(targetCount / 2) + 4)
    const batch2Target = Math.max(22, Math.ceil(targetCount / 2) + 4)

    const sharedContext = [
      `NICHE NAME: ${niche.name}`,
      niche.description ? `DESCRIPTION: ${niche.description}` : '',
      Array.isArray(niche.keywords) && niche.keywords.length
        ? `SEED KEYWORDS: ${niche.keywords.join(', ')}`
        : ''
    ].filter(Boolean).join('\n')

    const batch1Prompt = `${sharedContext}\nTARGET COUNT: ${batch1Target} real, notable publications, podcasts, and data/event organizations.`
    const batch2Prompt = `${sharedContext}\nTARGET COUNT: ${batch2Target} real, notable individual creators, viral commentary pages, and cross-niche format inspiration accounts.`

    const [batch1Res, batch2Settled] = await Promise.all([
      generateStructuredJson({
        systemPrompt: SYSTEM_PROMPT_BATCH_1,
        userPrompt: batch1Prompt,
        jsonSchema: DISCOVERY_SCHEMA,
        schemaName: 'niche_source_discovery_editorial',
        temperature: 0.15
      }),
      targetCount >= 35
        ? generateStructuredJson({
            systemPrompt: SYSTEM_PROMPT_BATCH_2,
            userPrompt: batch2Prompt,
            jsonSchema: CREATORS_BATCH_SCHEMA,
            schemaName: 'niche_source_discovery_creators',
            temperature: 0.15
          }).catch(() => null)
        : Promise.resolve(null)
    ])

    provider = batch1Res.provider
    model = batch1Res.model
    const discoveredKeywords = (batch1Res.data.keywords || []).map(k => String(k).trim()).filter(Boolean).slice(0, 12)
    const rawCombined = [
      ...(batch1Res.data.sources || []),
      ...(batch2Settled?.data?.sources || [])
    ]
    const cleanedSources = await verifyDiscoveredSourcesBatch(sanitizeRawSources(rawCombined), {
      nicheKeywords: [...(niche.keywords || []), ...discoveredKeywords]
    })

    discoveryData = {
      keywords: discoveredKeywords,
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
            verifiedVersion: CURRENT_VERIFIED_VERSION,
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

    const updateDoc = forceRefresh
      ? {
          $set: {
            handles: src.handles,
            ...(src.handleStatus ? { handleStatus: src.handleStatus } : {}),
            ...(src.handleProvenance ? { handleProvenance: src.handleProvenance } : {}),
            ...(src.wikidataId ? { wikidataId: src.wikidataId } : {})
          },
          $setOnInsert: {
            userId: ownerUserId,
            nicheId: niche._id,
            name: src.name,
            slug,
            category: src.category,
            weight: src.weight,
            isCrossNiche: src.isCrossNiche,
            isCustom: false,
            isActive: true
          }
        }
      : {
          $setOnInsert: {
            userId: ownerUserId,
            nicheId: niche._id,
            name: src.name,
            slug,
            category: src.category,
            handles: src.handles,
            ...(src.handleStatus ? { handleStatus: src.handleStatus } : {}),
            ...(src.handleProvenance ? { handleProvenance: src.handleProvenance } : {}),
            ...(src.wikidataId ? { wikidataId: src.wikidataId } : {}),
            weight: src.weight,
            isCrossNiche: src.isCrossNiche,
            isCustom: false,
            isActive: true
          }
        }

    const res = await TrackedSource.updateOne(
      { userId: ownerUserId, nicheId: niche._id, slug },
      updateDoc,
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
