const NicheProfile = require('../models/nicheProfileModel')
const TrackedSource = require('../models/trackedSourceModel')
const { ensureDefaultHipHopNiche } = require('../seeds/seedSources')
const { discoverAndSeedNicheSources } = require('../services/nicheDiscoveryService')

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
  await ensureDefaultHipHopNiche()
  const niches = await NicheProfile.find({ isActive: true })
    .sort({ isBuiltIn: -1, createdAt: 1 })
    .lean()

  const counts = await TrackedSource.aggregate([
    { $group: { _id: '$nicheId', total: { $sum: 1 }, active: { $sum: { $cond: ['$isActive', 1, 0] } } } }
  ])
  const countMap = new Map(counts.map(c => [String(c._id), { total: c.total, active: c.active }]))

  const formatted = niches.map(n => {
    const stat = countMap.get(String(n._id)) || { total: 0, active: 0 }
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
      discovery = await discoverAndSeedNicheSources(niche)
    } catch (err) {
      discoveryWarning = err.message || 'Auto-discovery failed; you can retry from Sources Manager.'
    }
  }

  const sourceCount = await TrackedSource.countDocuments({ nicheId: niche._id })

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
  if (!niche) return res.status(404).json({ message: 'Niche not found.' })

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
  const sourceCount = await TrackedSource.countDocuments({ nicheId: niche._id })
  return res.json({
    ...niche.toObject(),
    sourceCount,
    activeSourceCount: await TrackedSource.countDocuments({ nicheId: niche._id, isActive: true })
  })
}

const deleteNiche = async (req, res) => {
  const niche = await NicheProfile.findById(req.params.id)
  if (!niche) return res.status(404).json({ message: 'Niche not found.' })
  if (niche.isBuiltIn) {
    return res.status(400).json({ message: 'Built-in default niche cannot be deleted.' })
  }

  await TrackedSource.deleteMany({ nicheId: niche._id })
  await NicheProfile.findByIdAndDelete(niche._id)
  return res.json({ deleted: true, id: req.params.id })
}

const discoverNicheSources = async (req, res) => {
  const niche = await NicheProfile.findById(req.params.id)
  if (!niche) return res.status(404).json({ message: 'Niche not found.' })

  const targetCount = Math.min(50, Math.max(10, Number(req.body?.targetCount) || 30))
  const discovery = await discoverAndSeedNicheSources(niche, { targetCount })
  const sourceCount = await TrackedSource.countDocuments({ nicheId: niche._id })

  return res.json({
    niche: {
      ...niche.toObject(),
      sourceCount,
      activeSourceCount: await TrackedSource.countDocuments({ nicheId: niche._id, isActive: true })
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
