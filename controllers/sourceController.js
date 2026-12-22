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
  cleanPlatformHandle,
  validateHandleSyntax,
  verifyOrResolveYouTubeHandle,
  verifyAndResolveHandles,
  mapWithConcurrency
} = require('../utils/handleValidator')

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

const createSource = async (req, res) => {
  const { name, category = 'custom', handles = {}, weight = 1.1, nicheId, isCrossNiche = false } = req.body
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

  const created = await TrackedSource.create({
    userId,
    nicheId: resolvedNicheId,
    name: displayName,
    slug,
    category,
    handles: cleanedHandles,
    handleStatus: {
      x: 'unverified',
      instagram: 'unverified',
      tiktok: 'unverified',
      facebook: 'unverified',
      youtube: ytVerified ? 'verified' : 'unverified',
      lastVerifiedAt: ytVerified ? new Date() : null
    },
    weight: Number(weight) || 1.1,
    isCrossNiche: Boolean(isCrossNiche) || category === 'cross_niche',
    isCustom: true,
    isActive: true
  })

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

    for (const plat of ['x', 'instagram', 'tiktok', 'facebook', 'youtube']) {
      if (cleaned[plat] !== (prevHandles[plat] || '')) {
        nextStatus[plat] = plat === 'youtube' && ytVerified ? 'verified' : 'unverified'
      }
    }

    source.handles = cleaned
    source.handleStatus = nextStatus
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

  const { autoRemoveInvalid = false } = req.body || {}
  const { handles, handleStatus } = await verifyAndResolveHandles(source.handles || {}, {
    sourceName: source.name,
    verifyNetwork: true,
    preferWebsiteLinks: true
  })

  if (autoRemoveInvalid) {
    for (const plat of ['x', 'instagram', 'tiktok', 'facebook', 'youtube']) {
      if (handleStatus[plat] === 'invalid') {
        handles[plat] = ''
        handleStatus[plat] = 'unverified'
      }
    }
  }

  source.handles = handles
  source.handleStatus = handleStatus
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
    return res.json({ checked: 0, verifiedCount: 0, invalidCount: 0, updatedHandles: 0 })
  }

  let verifiedCount = 0
  let invalidCount = 0
  let updatedHandles = 0

  await mapWithConcurrency(sources, 8, async (src) => {
    const beforeJson = JSON.stringify(src.handles?.toObject ? src.handles.toObject() : src.handles)
    const { handles, handleStatus } = await verifyAndResolveHandles(src.handles || {}, {
      sourceName: src.name,
      verifyNetwork: true,
      preferWebsiteLinks: true
    })

    for (const plat of ['x', 'instagram', 'tiktok', 'facebook', 'youtube']) {
      if (handleStatus[plat] === 'verified') verifiedCount += 1
      if (handleStatus[plat] === 'invalid') {
        invalidCount += 1
        if (autoRemoveInvalid) {
          handles[plat] = ''
          handleStatus[plat] = 'unverified'
        }
      }
    }

    if (JSON.stringify(handles) !== beforeJson) {
      updatedHandles += 1
    }

    src.handles = handles
    src.handleStatus = handleStatus
    await src.save()
  })

  return res.json({
    checked: sources.length,
    verifiedCount,
    invalidCount,
    updatedHandles
  })
}

module.exports = {
  listSources,
  seedSources,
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
