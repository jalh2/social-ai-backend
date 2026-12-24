const NicheProfile = require('../models/nicheProfileModel')
const TrackedSource = require('../models/trackedSourceModel')
const { discoverAndSeedNicheSources } = require('../services/nicheDiscoveryService')
const { invalidateHeadlineCache } = require('../services/headlineFeedService')

const canAccessNiche = (niche, sessionUser) => {
  if (!niche || !sessionUser) return false
  if (sessionUser.role === 'admin') return true
  return String(niche.userId || '') === String(sessionUser.id || '')
}

const slugify = (value = '') =>
  String(value || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || `niche-${Date.now()}`

const parseStringList = (input) => {
  if (Array.isArray(input)) {
    return input.map(s => String(s || '').trim()).filter(Boolean)
  }
  if (typeof input === 'string') {
    return input.split(',').map(s => s.trim()).filter(Boolean)
  }
  return []
}

const listNiches = async (req, res) => {
  const userId = req.session?.user?.id || null
  const isAdmin = req.session?.user?.role === 'admin'
  const query = isAdmin
    ? { isActive: true, $or: [{ userId }, { userId: null }] }
    : { isActive: true, userId }

  const niches = await NicheProfile.find(query)
    .sort({ isBuiltIn: -1, createdAt: 1 })
    .lean()

  const mongoose = require('mongoose')
  const userObjId = userId && mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : null

  const [userCounts, templateCounts] = await Promise.all([
    userObjId
      ? TrackedSource.aggregate([
          { $match: { userId: userObjId } },
          { $group: { _id: '$nicheId', total: { $sum: 1 }, active: { $sum: { $cond: ['$isActive', 1, 0] } } } }
        ])
      : Promise.resolve([]),
    TrackedSource.aggregate([
      { $match: { userId: null } },
      { $group: { _id: '$nicheId', total: { $sum: 1 }, active: { $sum: { $cond: ['$isActive', 1, 0] } } } }
    ])
  ])
  const userCountMap = new Map(userCounts.map(c => [String(c._id), { total: c.total, active: c.active }]))
  const templateCountMap = new Map(templateCounts.map(c => [String(c._id), { total: c.total, active: c.active }]))

  const formatted = niches.map(n => {
    const stat = userCountMap.get(String(n._id)) || templateCountMap.get(String(n._id)) || { total: 0, active: 0 }
    return {
      ...n,
      sourceCount: stat.total,
      activeSourceCount: stat.active
    }
  })

  return res.json(formatted)
}

const createNiche = async (req, res) => {
  const {
    name,
    description = '',
    keywords = [],
    angleQueryTerms = [],
    strictConflictFilter = false,
    producerPersona = '',
    creatorContext = {},
    autoDiscover = true
  } = req.body

  if (!name || !String(name).trim()) {
    return res.status(400).json({ message: 'Niche name is required.' })
  }

  const cleanName = String(name).trim()
  let slug = slugify(cleanName)
  const existing = await NicheProfile.findOne({ slug })
  if (existing) {
    slug = `${slug}-${Date.now().toString().slice(-4)}`
  }

  const niche = await NicheProfile.create({
    userId: req.session?.user?.id || null,
    name: cleanName,
    slug,
    description: String(description || '').trim(),
    keywords: parseStringList(keywords),
    angleQueryTerms: parseStringList(angleQueryTerms),
    strictConflictFilter: Boolean(strictConflictFilter),
    producerPersona: String(producerPersona || '').trim(),
    creatorContext: {
      background: String(creatorContext.background || '').trim(),
      tone: String(creatorContext.tone || 'conversational, sharp, authentic').trim(),
      personalProof: String(creatorContext.personalProof || '').trim(),
      offerOrCta: String(creatorContext.offerOrCta || '').trim(),
      targetIdentityTags: parseStringList(creatorContext.targetIdentityTags)
    },
    isBuiltIn: false,
    isActive: true
  })

  let discovery = null
  let discoveryWarning = ''

  if (autoDiscover !== false) {
    try {
      discovery = await discoverAndSeedNicheSources(niche, { userId: req.session?.user?.id || null })
    } catch (err) {
      discoveryWarning = err.message || 'Auto-discovery failed; you can retry from Sources Manager.'
    }
  }

  const sourceCount = await TrackedSource.countDocuments({ nicheId: niche._id, userId: req.session?.user?.id || null })

  return res.status(201).json({
    niche: {
      ...niche.toObject(),
      sourceCount,
      activeSourceCount: sourceCount
    },
    discovery,
    discoveryWarning
  })
}

const updateNiche = async (req, res) => {
  const niche = await NicheProfile.findById(req.params.id)
  if (!niche || !canAccessNiche(niche, req.session?.user)) {
    return res.status(404).json({ message: 'Niche not found.' })
  }

  if (typeof req.body.name === 'string' && req.body.name.trim()) niche.name = req.body.name.trim()
  if (typeof req.body.description === 'string') niche.description = req.body.description.trim()
  if (req.body.keywords !== undefined) niche.keywords = parseStringList(req.body.keywords)
  if (req.body.angleQueryTerms !== undefined) niche.angleQueryTerms = parseStringList(req.body.angleQueryTerms)
  if (typeof req.body.strictConflictFilter === 'boolean') niche.strictConflictFilter = req.body.strictConflictFilter
  if (typeof req.body.producerPersona === 'string') niche.producerPersona = req.body.producerPersona.trim()

  if (req.body.creatorContext && typeof req.body.creatorContext === 'object') {
    const cc = req.body.creatorContext
    niche.creatorContext = {
      background: cc.background !== undefined ? String(cc.background).trim() : (niche.creatorContext?.background || ''),
      tone: cc.tone !== undefined ? String(cc.tone).trim() : (niche.creatorContext?.tone || ''),
      personalProof: cc.personalProof !== undefined ? String(cc.personalProof).trim() : (niche.creatorContext?.personalProof || ''),
      offerOrCta: cc.offerOrCta !== undefined ? String(cc.offerOrCta).trim() : (niche.creatorContext?.offerOrCta || ''),
      targetIdentityTags: cc.targetIdentityTags !== undefined
        ? parseStringList(cc.targetIdentityTags)
        : (niche.creatorContext?.targetIdentityTags || [])
    }
  }

  await niche.save()
  invalidateHeadlineCache(niche._id)

  if (req.body.rediscover === true) {
    try {
      await discoverAndSeedNicheSources(niche, { forceRefresh: true, userId: req.session?.user?.id || null })
    } catch {
      // Non-blocking: still return updated niche settings
    }
  }

  const userId = req.session?.user?.id || null
  const sourceCount = await TrackedSource.countDocuments({ nicheId: niche._id, userId })
  return res.json({
    ...niche.toObject(),
    sourceCount,
    activeSourceCount: await TrackedSource.countDocuments({ nicheId: niche._id, userId, isActive: true })
  })
}

const deleteNiche = async (req, res) => {
  const niche = await NicheProfile.findById(req.params.id)
  if (!niche || !canAccessNiche(niche, req.session?.user)) {
    return res.status(404).json({ message: 'Niche not found.' })
  }
  if (niche.isBuiltIn) {
    return res.status(400).json({ message: 'Built-in default niche cannot be deleted.' })
  }

  await TrackedSource.deleteMany({ nicheId: niche._id, userId: niche.userId || req.session?.user?.id || null })
  invalidateHeadlineCache(niche._id, { purgeSaved: true })
  await NicheProfile.findByIdAndDelete(niche._id)
  return res.json({ deleted: true, id: req.params.id })
}

const discoverNicheSources = async (req, res) => {
  const niche = await NicheProfile.findById(req.params.id)
  if (!niche || !canAccessNiche(niche, req.session?.user)) {
    return res.status(404).json({ message: 'Niche not found.' })
  }

  const targetCount = Math.min(80, Math.max(15, Number(req.body?.targetCount) || 60))
  const forceRefresh = Boolean(req.body?.forceRefresh)
  const userId = req.session?.user?.id || null
  const discovery = await discoverAndSeedNicheSources(niche, { targetCount, forceRefresh, userId })
  const sourceCount = await TrackedSource.countDocuments({ nicheId: niche._id, userId })

  return res.json({
    niche: {
      ...niche.toObject(),
      sourceCount,
      activeSourceCount: await TrackedSource.countDocuments({ nicheId: niche._id, userId, isActive: true })
    },
    discovery
  })
}

module.exports = {
  listNiches,
  createNiche,
  updateNiche,
  deleteNiche,
  discoverNicheSources
}
