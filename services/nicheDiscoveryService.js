const TrackedSource = require('../models/trackedSourceModel')
const { generateStructuredJson } = require('../utils/llmClient')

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
      items: {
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
    }
  }
}

const SYSTEM_PROMPT = `You are a senior social media research strategist and creator-economy analyst.
Given any niche or topic, you curate a high-signal list of REAL, well-known, authoritative accounts, publications, podcasts, creators, and data/news pages in that niche—plus a small set of cross-niche viral format inspiration accounts.

RULES:
1. Return ONLY real, verifiable outlets, podcasts, journalists, creators, and pages—NEVER invent fake handles or placeholder domains.
2. Provide 25 to 35 sources balanced across:
   - publications (8-10): top blogs, magazines, trade sites with clean domain (e.g. "techcrunch.com") and handles
   - podcasts (6-8): top YouTube shows, video podcasts, and interview channels
   - culture (7-10): viral commentary creators, breaking news X/IG/TikTok accounts in the niche
   - charts (3-4): data, analytics, stats, rankings, or major event pages
   - cross_niche (4-5): high-retention storytelling/format inspiration accounts from adjacent or broad niches (set isCrossNiche: true)
3. For handles (x, instagram, tiktok, facebook), return ONLY the username without "@" or URLs. Leave empty string "" if unknown.
4. For youtube, return the channel name or @handle. For domain, return bare domain like "espn.com". For rssUrl, leave "" unless you are certain of the exact feed URL.
5. angleQueryTerms should be 10-15 high-tension or high-curiosity news keywords that surface compelling stories in this niche (e.g. controversy, breakthrough, exposed, backlash, lawsuit, breakdown, mistake, record, upset).
6. producerPersona should be a crisp 1-sentence editorial persona tailored to this niche (e.g., "You are a sharp, disciplined Tech & AI investigative video producer.").`

const discoverAndSeedNicheSources = async (niche, { targetCount = 30 } = {}) => {
  const userPrompt = [
    `NICHE NAME: ${niche.name}`,
    niche.description ? `DESCRIPTION: ${niche.description}` : '',
    Array.isArray(niche.keywords) && niche.keywords.length
      ? `SEED KEYWORDS: ${niche.keywords.join(', ')}`
      : '',
    `TARGET COUNT: Around ${targetCount} real sources.`
  ].filter(Boolean).join('\n')

  const { data, provider, model } = await generateStructuredJson({
    systemPrompt: SYSTEM_PROMPT,
    userPrompt,
    jsonSchema: DISCOVERY_SCHEMA,
    schemaName: 'niche_source_discovery'
  })

  // Enrich niche defaults where empty
  let nicheUpdated = false
  if ((!niche.keywords || niche.keywords.length === 0) && Array.isArray(data.keywords) && data.keywords.length) {
    niche.keywords = data.keywords.map(k => String(k).trim()).filter(Boolean).slice(0, 12)
    nicheUpdated = true
  }
  if ((!niche.angleQueryTerms || niche.angleQueryTerms.length === 0) && Array.isArray(data.angleQueryTerms) && data.angleQueryTerms.length) {
    niche.angleQueryTerms = data.angleQueryTerms.map(k => String(k).trim()).filter(Boolean).slice(0, 18)
    nicheUpdated = true
  }
  if (!niche.producerPersona && data.producerPersona) {
    niche.producerPersona = String(data.producerPersona).trim()
    nicheUpdated = true
  }
  if ((!niche.creatorContext?.targetIdentityTags || niche.creatorContext.targetIdentityTags.length === 0) && Array.isArray(data.suggestedIdentityTags)) {
    niche.creatorContext = {
      ...(niche.creatorContext?.toObject ? niche.creatorContext.toObject() : niche.creatorContext || {}),
      targetIdentityTags: data.suggestedIdentityTags.map(t => String(t).trim()).filter(Boolean).slice(0, 8)
    }
    nicheUpdated = true
  }
  if (nicheUpdated) {
    await niche.save()
  }

  let inserted = 0
  let existing = 0
  const seenSlugs = new Set()

  for (const raw of (data.sources || [])) {
    const name = String(raw.name || '').trim()
    if (!name) continue

    const handles = {
      x: cleanHandle(raw.x),
      instagram: cleanHandle(raw.instagram),
      tiktok: cleanHandle(raw.tiktok),
      facebook: cleanHandle(raw.facebook),
      youtube: String(raw.youtube || '').trim(),
      domain: cleanDomain(raw.domain),
      rssUrl: /^https?:\/\//i.test(String(raw.rssUrl || '').trim()) ? String(raw.rssUrl).trim() : ''
    }

    if (!Object.values(handles).some(Boolean)) continue

    let slug = slugify(name)
    if (seenSlugs.has(slug)) {
      slug = `${slug}-${seenSlugs.size + 1}`
    }
    seenSlugs.add(slug)

    const validCategories = new Set(['publications', 'podcasts', 'culture', 'charts', 'cross_niche'])
    const category = validCategories.has(raw.category) ? raw.category : 'culture'
    const weight = Math.min(2.0, Math.max(0.5, Number(raw.weight) || 1.1))

    const res = await TrackedSource.updateOne(
      { nicheId: niche._id, slug },
      {
        $setOnInsert: {
          nicheId: niche._id,
          name,
          slug,
          category,
          handles,
          weight,
          isCrossNiche: Boolean(raw.isCrossNiche) || category === 'cross_niche',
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
    inserted,
    existing,
    totalDiscovered: inserted + existing
  }
}

module.exports = { discoverAndSeedNicheSources }
