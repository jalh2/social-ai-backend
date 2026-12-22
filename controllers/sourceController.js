const TrackedSource = require('../models/trackedSourceModel')
const SourceFeedSnapshot = require('../models/sourceFeedSnapshotModel')
const { upsertDefaultSources } = require('../seeds/seedSources')
const { invalidateHeadlineCache } = require('../services/headlineFeedService')
const {
  getSourceFeed,
  crawlSourceFeed,
  analyzeSourcePerformance
} = require('../services/sourceFeedService')
const {
  cleanDomain,
  validateHandleSyntax,
  verifyOrResolveYouTubeHandle,
  verifyAndResolveHandles,
  mapWithConcurrency
} = require('../utils/handleValidator')
const { upsertVerifiedAccount } = require('../services/verifiedAccountService')

const PROVENANCE_LABELS = {
  wikidata: 'Wikipedia/Wikidata',
  website: 'Official Website',
  youtube_links: 'YouTube Channel Links',
  link_in_bio: 'Link-in-Bio',
  apify_search: 'Apify Profile Search',
  apify_crawl: 'Apify Feed Crawl',
  live_probe: 'Live Platform Check',
  registry: 'Verified Registry',
  manual: 'Manual'
}

const formatResolutionSummary = ({ handles = {}, handleStatus = {}, handleProvenance = {}, wikidataId = '' }) => {
  const verifiedPlats = ['x', 'instagram', 'tiktok', 'youtube', 'facebook'].filter(
    p => handleStatus[p] === 'verified' && Boolean(handles[p])
  )
  if (verifiedPlats.length === 0 && !handles.domain) {
    return 'No verified social handles were found automatically. You can paste a website domain, YouTube channel, or @handle manually.'
  }

  const provSet = new Set()
  for (const p of [...verifiedPlats, 'domain']) {
    const prov = handleProvenance[p]
    if (prov && PROVENANCE_LABELS[prov]) {
      provSet.add(
        prov === 'wikidata' && wikidataId
          ? `Wikipedia/Wikidata (${wikidataId})`
          : PROVENANCE_LABELS[prov]
      )
    }
  }

  const viaText = provSet.size > 0 ? ` via ${[...provSet].join(', ')}` : ''
  return `Found ${verifiedPlats.length} verified social handle${verifiedPlats.length === 1 ? '' : 's'}${handles.domain ? ` + ${handles.domain}` : ''}${viaText}.`
}

const resolveNicheId = (rawNicheId) => {
  if (rawNicheId && String(rawNicheId).trim()) {
    return String(rawNicheId).trim()
  }
  return null
}

const slugify = (value = '') =>
  String(value)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || `source-${Date.now()}`

const ensureUserSourceCopy = async (userId, nicheId) => {
  if (!userId || !nicheId) return
  await TrackedSource.ensurePerUserSourceIndex()

  const userExistingCount = await TrackedSource.countDocuments({ userId, nicheId })
  if (userExistingCount > 0) return

  const sharedTemplates = await TrackedSource.find({ userId: null, nicheId }).lean()
  if (!sharedTemplates.length) return

  const ops = sharedTemplates.map(tpl => ({
    updateOne: {
      filter: { userId, nicheId, slug: tpl.slug },
      update: {
        $setOnInsert: {
          userId,
          nicheId,
          name: tpl.name,
          slug: tpl.slug,
          category: tpl.category,
          handles: tpl.handles || {},
          handleStatus: tpl.handleStatus || undefined,
          handleProvenance: tpl.handleProvenance || undefined,
          wikidataId: tpl.wikidataId || '',
          baselineMetrics: tpl.baselineMetrics || {},
          weight: tpl.weight ?? 1,
          isCrossNiche: Boolean(tpl.isCrossNiche),
          isCustom: Boolean(tpl.isCustom),
          isActive: tpl.isActive !== false
        }
      },
      upsert: true
    }
  }))

  await TrackedSource.bulkWrite(ops, { ordered: false }).catch(() => {})
}

const listSources = async (req, res) => {
  const { category, platform, q, activeOnly, nicheId } = req.query
  const resolvedNicheId = resolveNicheId(nicheId)
  if (!resolvedNicheId) {
    return res.json([])
  }
  const userId = req.session?.user?.id || null
  await ensureUserSourceCopy(userId, resolvedNicheId)

  const filter = { nicheId: resolvedNicheId, userId }

  if (category && category !== 'all') {
    filter.category = category
  }

  if (activeOnly === 'true' || activeOnly === '1') {
    filter.isActive = true
  }

  if (platform && ['x', 'instagram', 'tiktok', 'facebook', 'youtube', 'domain', 'rssUrl'].includes(platform)) {
    filter[`handles.${platform}`] = { $ne: '' }
  }

  if (q && String(q).trim()) {
    const regex = new RegExp(String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    filter.$or = [
      { name: regex },
      { 'handles.x': regex },
      { 'handles.instagram': regex },
      { 'handles.tiktok': regex },
      { 'handles.facebook': regex },
      { 'handles.youtube': regex },
      { 'handles.domain': regex }
    ]
  }

  const sources = await TrackedSource.find(filter).sort({ isCustom: -1, weight: -1, name: 1 })
  return res.json(sources)
}

const seedSources = async (req, res) => {
  const result = await upsertDefaultSources()
  const userId = req.session?.user?.id || null
  if (userId && result?.nicheId) {
    await TrackedSource.ensurePerUserSourceIndex()
    const sharedTemplates = await TrackedSource.find({ userId: null, nicheId: result.nicheId }).lean()
    if (sharedTemplates.length) {
      const ops = sharedTemplates.map(tpl => ({
        updateOne: {
          filter: { userId, nicheId: result.nicheId, slug: tpl.slug },
          update: {
            $set: {
              handles: tpl.handles || {}
            },
            $setOnInsert: {
              userId,
              nicheId: result.nicheId,
              name: tpl.name,
              slug: tpl.slug,
              category: tpl.category,
              baselineMetrics: tpl.baselineMetrics || {},
              weight: tpl.weight ?? 1,
              isCrossNiche: Boolean(tpl.isCrossNiche),
              isCustom: false,
              isActive: true
            }
          },
          upsert: true
        }
      }))
      await TrackedSource.bulkWrite(ops, { ordered: false }).catch(() => {})
    }
  }
  return res.json(result)
}

const sanitizeSubmittedHandles = async (rawHandles = {}, sourceName = '') => {
  const errors = []
  const cleaned = {}

  for (const plat of ['x', 'instagram', 'tiktok', 'facebook']) {
    const rawVal = String(rawHandles[plat] || '').trim()
    if (!rawVal) {
      cleaned[plat] = ''
      continue
    }
    const check = validateHandleSyntax(plat, rawVal)
    if (!check.valid) {
      errors.push(check.reason || `Invalid ${plat} handle "${rawVal}"`)
    } else {
      cleaned[plat] = check.clean
    }
  }

  const rawYt = String(rawHandles.youtube || '').trim()
  let ytVerified = false
  if (!rawYt) {
    cleaned.youtube = ''
  } else {
    const ytCheck = validateHandleSyntax('youtube', rawYt)
    if (ytCheck.valid) {
      cleaned.youtube = ytCheck.clean
    } else if (ytCheck.needsResolution) {
      const resolved = await verifyOrResolveYouTubeHandle(rawYt, sourceName)
      if (resolved.handle) {
        cleaned.youtube = resolved.handle
        ytVerified = true
      } else {
        errors.push(`Could not resolve YouTube channel "${rawYt}". Enter its exact @handle (e.g. @ChannelHandle).`)
      }
    } else {
      errors.push(ytCheck.reason || `Invalid YouTube handle "${rawYt}"`)
    }
  }

  const rawDomain = String(rawHandles.domain || '').trim()
  if (!rawDomain) {
    cleaned.domain = ''
  } else {
    const d = cleanDomain(rawDomain)
    if (!d) errors.push(`Invalid website domain "${rawDomain}"`)
    else cleaned.domain = d
  }

  const rawRss = String(rawHandles.rssUrl || '').trim()
  if (!rawRss) {
    cleaned.rssUrl = ''
  } else if (!/^https?:\/\//i.test(rawRss)) {
    errors.push('RSS URL must start with http:// or https://')
  } else {
    cleaned.rssUrl = rawRss
  }

  return { cleaned, errors, ytVerified }
}

/**
 * 1-Click Auto-Find Handles endpoint (POST /api/sources/resolve-handles).
 * Resolves verified handles for any person, podcast, brand, or publication name/domain
 * via VerifiedAccount Registry -> Wikipedia/Wikidata -> Official Website JSON-LD ->
 * YouTube Channel External Links -> Live Probes -> Apify Anti-Parody Search.
 */
const resolveSourceHandles = async (req, res) => {
  const {
    name = '',
    category = 'custom',
    handles = {},
    aliases = [],
    useApifySearch = true
  } = req.body || {}

  const cleanName = String(name || '').trim()
  const cleanDom = cleanDomain(handles?.domain)
  const cleanYt = String(handles?.youtube || '').trim()

  if (!cleanName && !cleanDom && !cleanYt) {
    return res.status(400).json({
      message: 'Enter a Display Name, Website Domain, or YouTube Channel first to auto-find handles.'
    })
  }

  const resolved = await verifyAndResolveHandles(handles || {}, {
    sourceName: cleanName,
    aliases: Array.isArray(aliases) ? aliases : [],
    category,
    verifyNetwork: true,
    preferWebsiteLinks: true,
    useRegistry: true,
    useWikidata: true,
    useYouTubeLinks: true,
    useApifySearch: Boolean(useApifySearch),
    strictDropUnverified: true,
    persistToRegistry: true,
    isCustom: category === 'custom'
  })

  return res.json({
    name: cleanName,
    handles: resolved.handles,
    handleStatus: resolved.handleStatus,
    handleProvenance: resolved.handleProvenance,
    wikidataId: resolved.wikidataId || '',
    wikipediaUrl: resolved.wikipediaUrl || '',
    summary: formatResolutionSummary(resolved)
  })
}

const createSource = async (req, res) => {
  const {
    name,
    category = 'custom',
    handles = {},
    handleStatus: submittedStatus = {},
    handleProvenance: submittedProv = {},
    wikidataId = '',
    weight = 1.1,
    nicheId,
    isCrossNiche = false
  } = req.body
  const resolvedNicheId = resolveNicheId(nicheId)
  if (!resolvedNicheId) {
    return res.status(400).json({ message: 'Create and select a niche before adding sources.' })
  }
  const userId = req.session?.user?.id || null
  await TrackedSource.ensurePerUserSourceIndex()

  const { cleaned: cleanedHandles, errors, ytVerified } = await sanitizeSubmittedHandles(handles, name)
  if (errors.length > 0) {
    return res.status(400).json({ message: errors.join('. ') })
  }

  const hasAnyHandle = Object.values(cleanedHandles).some(Boolean)
  const displayName = String(name || cleanedHandles.x || cleanedHandles.instagram || cleanedHandles.tiktok || cleanedHandles.youtube || cleanedHandles.facebook || '').trim()

  if (!displayName || !hasAnyHandle) {
    return res.status(400).json({ message: 'Provide a name and at least one valid social handle, domain, or RSS URL.' })
  }

  let slug = slugify(displayName)
  const collision = await TrackedSource.findOne({ userId, nicheId: resolvedNicheId, slug })
  if (collision) {
    slug = `${slug}-${Date.now().toString().slice(-4)}`
  }

  const nextStatus = {
    x: submittedStatus?.x === 'verified' && cleanedHandles.x ? 'verified' : 'unverified',
    instagram: submittedStatus?.instagram === 'verified' && cleanedHandles.instagram ? 'verified' : 'unverified',
    tiktok: submittedStatus?.tiktok === 'verified' && cleanedHandles.tiktok ? 'verified' : 'unverified',
    facebook: submittedStatus?.facebook === 'verified' && cleanedHandles.facebook ? 'verified' : 'unverified',
    youtube: (ytVerified || submittedStatus?.youtube === 'verified') && cleanedHandles.youtube ? 'verified' : 'unverified',
    lastVerifiedAt: null
  }
  if (['x', 'instagram', 'tiktok', 'facebook', 'youtube'].some(p => nextStatus[p] === 'verified')) {
    nextStatus.lastVerifiedAt = new Date()
  }

  const nextProv = {
    x: cleanedHandles.x ? (submittedProv?.x || 'manual') : '',
    instagram: cleanedHandles.instagram ? (submittedProv?.instagram || 'manual') : '',
    tiktok: cleanedHandles.tiktok ? (submittedProv?.tiktok || 'manual') : '',
    facebook: cleanedHandles.facebook ? (submittedProv?.facebook || 'manual') : '',
    youtube: cleanedHandles.youtube ? (submittedProv?.youtube || (ytVerified ? 'live_probe' : 'manual')) : '',
    domain: cleanedHandles.domain ? (submittedProv?.domain || 'manual') : ''
  }

  const created = await TrackedSource.create({
    userId,
    nicheId: resolvedNicheId,
    name: displayName,
    slug,
    category,
    handles: cleanedHandles,
    handleStatus: nextStatus,
    handleProvenance: nextProv,
    wikidataId: String(wikidataId || '').trim(),
    weight: Number(weight) || 1.1,
    isCrossNiche: Boolean(isCrossNiche) || category === 'cross_niche',
    isCustom: true,
    isActive: true
  })

  // Enrich VerifiedAccount registry with user-provided / auto-found custom handles
  upsertVerifiedAccount({
    name: displayName,
    wikidataId: created.wikidataId,
    handles: cleanedHandles,
    handleProvenance: nextProv
  }).catch(() => {})

  return res.status(201).json(created)
}

const updateSource = async (req, res) => {
  const { id } = req.params
  const userId = req.session?.user?.id || null
  const source = await TrackedSource.findOne({ _id: id, userId })
  if (!source) return res.status(404).json({ message: 'Source not found' })

  if (typeof req.body.isActive === 'boolean') source.isActive = req.body.isActive
  if (typeof req.body.isCrossNiche === 'boolean') source.isCrossNiche = req.body.isCrossNiche
  if (typeof req.body.name === 'string' && req.body.name.trim()) source.name = req.body.name.trim()
  if (typeof req.body.category === 'string') source.category = req.body.category
  if (req.body.weight !== undefined) source.weight = Number(req.body.weight) || source.weight

  if (req.body.handles && typeof req.body.handles === 'object') {
    const mergedRaw = {
      x: req.body.handles.x !== undefined ? req.body.handles.x : source.handles?.x,
      instagram: req.body.handles.instagram !== undefined ? req.body.handles.instagram : source.handles?.instagram,
      tiktok: req.body.handles.tiktok !== undefined ? req.body.handles.tiktok : (source.handles?.tiktok || ''),
      facebook: req.body.handles.facebook !== undefined ? req.body.handles.facebook : source.handles?.facebook,
      youtube: req.body.handles.youtube !== undefined ? req.body.handles.youtube : source.handles?.youtube,
      domain: req.body.handles.domain !== undefined ? req.body.handles.domain : source.handles?.domain,
      rssUrl: req.body.handles.rssUrl !== undefined ? req.body.handles.rssUrl : source.handles?.rssUrl
    }

    const { cleaned, errors, ytVerified } = await sanitizeSubmittedHandles(mergedRaw, source.name)
    if (errors.length > 0) {
      return res.status(400).json({ message: errors.join('. ') })
    }

    const prevHandles = source.handles?.toObject ? source.handles.toObject() : (source.handles || {})
    const nextStatus = source.handleStatus?.toObject
      ? source.handleStatus.toObject()
      : { ...(source.handleStatus || {}) }
    const nextProv = source.handleProvenance?.toObject
      ? source.handleProvenance.toObject()
      : { ...(source.handleProvenance || {}) }

    const manualRegistryHandles = {}
    const manualRegistryProv = {}

    for (const plat of ['x', 'instagram', 'tiktok', 'facebook', 'youtube']) {
      if (cleaned[plat] !== (prevHandles[plat] || '')) {
        nextStatus[plat] = plat === 'youtube' && ytVerified ? 'verified' : 'unverified'
        nextProv[plat] = cleaned[plat] ? 'manual' : ''
        if (cleaned[plat]) {
          manualRegistryHandles[plat] = cleaned[plat]
          manualRegistryProv[plat] = 'manual'
        }
      }
    }
    if (cleaned.domain !== (prevHandles.domain || '')) {
      nextProv.domain = cleaned.domain ? 'manual' : ''
      if (cleaned.domain) {
        manualRegistryHandles.domain = cleaned.domain
        manualRegistryProv.domain = 'manual'
      }
    }

    source.handles = cleaned
    source.handleStatus = nextStatus
    source.handleProvenance = nextProv

    if (Object.keys(manualRegistryHandles).length > 0) {
      upsertVerifiedAccount({
        name: source.name,
        wikidataId: source.wikidataId || '',
        handles: manualRegistryHandles,
        handleProvenance: manualRegistryProv,
        allowOverwrite: true
      }).catch(() => {})
    }
  }

  await source.save()
  if (source.nicheId) invalidateHeadlineCache(source.nicheId)
  return res.json(source)
}

const deleteSource = async (req, res) => {
  const { id } = req.params
  const userId = req.session?.user?.id || null
  const deleted = await TrackedSource.findOneAndDelete({ _id: id, userId })
  if (!deleted) return res.status(404).json({ message: 'Source not found' })
  await SourceFeedSnapshot.deleteMany({ sourceId: deleted._id }).catch(() => {})
  if (deleted.nicheId) invalidateHeadlineCache(deleted.nicheId)
  return res.json({ deleted: true, id, nicheId: deleted.nicheId || null })
}

const bulkToggleSources = async (req, res) => {
  const { category, isActive, nicheId } = req.body
  if (typeof isActive !== 'boolean') {
    return res.status(400).json({ message: 'isActive boolean is required' })
  }
  const resolvedNicheId = resolveNicheId(nicheId)
  if (!resolvedNicheId) {
    return res.status(400).json({ message: 'Select a niche first.' })
  }
  const userId = req.session?.user?.id || null
  const filter = { userId, nicheId: resolvedNicheId }
  if (category && category !== 'all') {
    filter.category = category
  }
  const result = await TrackedSource.updateMany(filter, { $set: { isActive } })
  invalidateHeadlineCache(resolvedNicheId)
  return res.json({ modifiedCount: result.modifiedCount })
}

const getSourceFeedHandler = async (req, res) => {
  const userId = req.session?.user?.id || null
  const source = await TrackedSource.findOne({ _id: req.params.id, userId }).lean()
  if (!source) return res.status(404).json({ message: 'Source not found' })

  const platform = String(req.query.platform || '').trim().toLowerCase()
  const data = await getSourceFeed(source, platform)
  return res.json(data)
}

const crawlSourceFeedHandler = async (req, res) => {
  const userId = req.session?.user?.id || null
  const source = await TrackedSource.findOne({ _id: req.params.id, userId }).lean()
  if (!source) return res.status(404).json({ message: 'Source not found' })

  const platform = String(req.body?.platform || '').trim().toLowerCase()
  const limit = Number(req.body?.limit) || 14
  try {
    const data = await crawlSourceFeed(source, platform, { limit })
    return res.json(data)
  } catch (err) {
    return res.status(err.statusCode || 500).json({ message: err.message || 'Failed to crawl source feed.' })
  }
}

const analyzeSourcePerformanceHandler = async (req, res) => {
  const userId = req.session?.user?.id || null
  const source = await TrackedSource.findOne({ _id: req.params.id, userId }).lean()
  if (!source) return res.status(404).json({ message: 'Source not found' })

  const platform = String(req.body?.platform || '').trim().toLowerCase()
  try {
    const data = await analyzeSourcePerformance(source, platform)
    return res.json(data)
  } catch (err) {
    return res.status(err.statusCode || 500).json({ message: err.message || 'Failed to analyze source performance.' })
  }
}

const verifySingleSource = async (req, res) => {
  const userId = req.session?.user?.id || null
  const source = await TrackedSource.findOne({ _id: req.params.id, userId })
  if (!source) return res.status(404).json({ message: 'Source not found' })

  const { autoRemoveInvalid = false, useApifySearch = true } = req.body || {}
  const resolved = await verifyAndResolveHandles(source.handles || {}, {
    sourceName: source.name,
    category: source.category,
    verifyNetwork: true,
    preferWebsiteLinks: true,
    useRegistry: true,
    useWikidata: true,
    useYouTubeLinks: true,
    useApifySearch: Boolean(useApifySearch),
    strictDropUnverified: false,
    persistToRegistry: true,
    isCustom: Boolean(source.isCustom)
  })

  const { handles, handleStatus, handleProvenance, wikidataId } = resolved

  if (autoRemoveInvalid) {
    for (const plat of ['x', 'instagram', 'tiktok', 'facebook', 'youtube']) {
      if (handleStatus[plat] === 'invalid') {
        handles[plat] = ''
        handleStatus[plat] = 'unverified'
        handleProvenance[plat] = ''
      }
    }
  }

  source.handles = handles
  source.handleStatus = handleStatus
  source.handleProvenance = handleProvenance
  if (wikidataId) source.wikidataId = wikidataId
  await source.save()

  return res.json(source)
}

const verifyBatchSources = async (req, res) => {
  const userId = req.session?.user?.id || null
  const resolvedNicheId = resolveNicheId(req.body?.nicheId)
  if (!resolvedNicheId) {
    return res.status(400).json({ message: 'Select a niche first.' })
  }

  const { autoRemoveInvalid = false } = req.body || {}
  const sources = await TrackedSource.find({ userId, nicheId: resolvedNicheId })
  if (!sources.length) {
    return res.json({ checked: 0, verifiedCount: 0, invalidCount: 0, updatedHandles: 0, wikidataEnriched: 0 })
  }

  let verifiedCount = 0
  let invalidCount = 0
  let updatedHandles = 0
  let wikidataEnriched = 0

  await mapWithConcurrency(sources, 8, async (src) => {
    const beforeJson = JSON.stringify(src.handles?.toObject ? src.handles.toObject() : src.handles)
    const resolved = await verifyAndResolveHandles(src.handles || {}, {
      sourceName: src.name,
      category: src.category,
      verifyNetwork: true,
      preferWebsiteLinks: true,
      useRegistry: true,
      useWikidata: true,
      useYouTubeLinks: true,
      useApifySearch: false, // $0 free batch verification across all sources
      strictDropUnverified: Boolean(autoRemoveInvalid),
      persistToRegistry: true,
      isCustom: Boolean(src.isCustom)
    })

    const { handles, handleStatus, handleProvenance, wikidataId } = resolved
    if (wikidataId) wikidataEnriched += 1

    for (const plat of ['x', 'instagram', 'tiktok', 'facebook', 'youtube']) {
      if (handleStatus[plat] === 'verified') verifiedCount += 1
      if (handleStatus[plat] === 'invalid') {
        invalidCount += 1
        if (autoRemoveInvalid) {
          handles[plat] = ''
          handleStatus[plat] = 'unverified'
          handleProvenance[plat] = ''
        }
      }
    }

    if (JSON.stringify(handles) !== beforeJson) {
      updatedHandles += 1
    }

    src.handles = handles
    src.handleStatus = handleStatus
    src.handleProvenance = handleProvenance
    if (wikidataId) src.wikidataId = wikidataId
    await src.save()
  })

  return res.json({
    checked: sources.length,
    verifiedCount,
    invalidCount,
    updatedHandles,
    wikidataEnriched
  })
}

module.exports = {
  listSources,
  seedSources,
  resolveSourceHandles,
  createSource,
  updateSource,
  deleteSource,
  bulkToggleSources,
  getSourceFeedHandler,
  crawlSourceFeedHandler,
  analyzeSourcePerformanceHandler,
  verifySingleSource,
  verifyBatchSources
}
