const TrackedSource = require('../models/trackedSourceModel')
const { upsertDefaultSources } = require('../seeds/seedSources')
const {
  getSourceFeed,
  crawlSourceFeed,
  analyzeSourcePerformance
} = require('../services/sourceFeedService')

const cleanHandle = (value = '') => String(value).trim().replace(/^@+/, '')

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
            $setOnInsert: {
              userId,
              nicheId: result.nicheId,
              name: tpl.name,
              slug: tpl.slug,
              category: tpl.category,
              handles: tpl.handles || {},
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

const createSource = async (req, res) => {
  const { name, category = 'custom', handles = {}, weight = 1.1, nicheId, isCrossNiche = false } = req.body
  const resolvedNicheId = resolveNicheId(nicheId)
  if (!resolvedNicheId) {
    return res.status(400).json({ message: 'Create and select a niche before adding sources.' })
  }
  const userId = req.session?.user?.id || null
  await TrackedSource.ensurePerUserSourceIndex()

  const cleanedHandles = {
    x: cleanHandle(handles.x),
    instagram: cleanHandle(handles.instagram),
    tiktok: cleanHandle(handles.tiktok),
    facebook: cleanHandle(handles.facebook),
    youtube: String(handles.youtube || '').trim(),
    domain: String(handles.domain || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, ''),
    rssUrl: String(handles.rssUrl || '').trim()
  }

  const hasAnyHandle = Object.values(cleanedHandles).some(Boolean)
  const displayName = String(name || cleanedHandles.x || cleanedHandles.instagram || cleanedHandles.tiktok || cleanedHandles.youtube || cleanedHandles.facebook || '').trim()

  if (!displayName || !hasAnyHandle) {
    return res.status(400).json({ message: 'Provide a name and at least one social handle, domain, or RSS URL.' })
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
    source.handles = {
      x: req.body.handles.x !== undefined ? cleanHandle(req.body.handles.x) : source.handles.x,
      instagram: req.body.handles.instagram !== undefined ? cleanHandle(req.body.handles.instagram) : source.handles.instagram,
      tiktok: req.body.handles.tiktok !== undefined ? cleanHandle(req.body.handles.tiktok) : (source.handles.tiktok || ''),
      facebook: req.body.handles.facebook !== undefined ? cleanHandle(req.body.handles.facebook) : source.handles.facebook,
      youtube: req.body.handles.youtube !== undefined ? String(req.body.handles.youtube).trim() : source.handles.youtube,
      domain: req.body.handles.domain !== undefined
        ? String(req.body.handles.domain).trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '')
        : source.handles.domain,
      rssUrl: req.body.handles.rssUrl !== undefined ? String(req.body.handles.rssUrl).trim() : source.handles.rssUrl
    }
  }

  await source.save()
  return res.json(source)
}

const deleteSource = async (req, res) => {
  const { id } = req.params
  const userId = req.session?.user?.id || null
  const deleted = await TrackedSource.findOneAndDelete({ _id: id, userId })
  if (!deleted) return res.status(404).json({ message: 'Source not found' })
  return res.json({ deleted: true, id })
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

module.exports = {
  listSources,
  seedSources,
  createSource,
  updateSource,
  deleteSource,
  bulkToggleSources,
  getSourceFeedHandler,
  crawlSourceFeedHandler,
  analyzeSourcePerformanceHandler
}
