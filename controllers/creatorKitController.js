const path = require('path')
const fs = require('fs')
const sharp = require('sharp')
const CreatorKit = require('../models/creatorKitModel')

const CREATOR_KIT_DIR = path.join(__dirname, '..', 'uploads', 'creator-kit')
const MAX_HEADSHOTS = 20
const MAX_SAVED_STYLES = 20

const slugify = (str = 'headshot') =>
  String(str || 'headshot')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'headshot'

const getOrCreateKit = async (userId) => {
  let kit = await CreatorKit.findOne({ userId })
  if (!kit) {
    kit = await CreatorKit.create({ userId, headshots: [], savedStyles: [] })
  }
  return kit
}

const getCreatorKit = async (req, res) => {
  const kit = await getOrCreateKit(req.session.user.id)
  return res.json({
    headshots: kit.headshots || [],
    savedStyles: kit.savedStyles || []
  })
}

const addHeadshot = async (req, res) => {
  if (!req.file || !req.file.buffer) {
    return res.status(400).json({ message: 'Please upload a headshot image.' })
  }

  const kit = await getOrCreateKit(req.session.user.id)
  if ((kit.headshots || []).length >= MAX_HEADSHOTS) {
    return res.status(400).json({ message: `Creator Kit limit reached (max ${MAX_HEADSHOTS} headshots). Delete one first.` })
  }

  const label = String(req.body.label || '').trim() || 'Creator Pose'
  const expressionTag = String(req.body.expressionTag || 'neutral').trim().toLowerCase() || 'neutral'

  const optimized = await sharp(req.file.buffer)
    .rotate()
    .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 90 })
    .toBuffer()

  fs.mkdirSync(CREATOR_KIT_DIR, { recursive: true })
  const fileName = `${Date.now()}-${slugify(expressionTag)}-${slugify(label)}.jpg`
  fs.writeFileSync(path.join(CREATOR_KIT_DIR, fileName), optimized)

  kit.headshots.unshift({
    label,
    expressionTag,
    fileName,
    localUrl: `/uploads/creator-kit/${encodeURIComponent(fileName)}`,
    mimeType: 'image/jpeg'
  })
  await kit.save()

  return res.status(201).json({
    headshot: kit.headshots[0],
    headshots: kit.headshots
  })
}

const deleteHeadshot = async (req, res) => {
  const { headshotId } = req.params
  const kit = await getOrCreateKit(req.session.user.id)
  const item = kit.headshots.id(headshotId)
  if (!item) {
    return res.status(404).json({ message: 'Headshot not found.' })
  }

  const filePath = path.join(CREATOR_KIT_DIR, path.basename(item.fileName))
  if (fs.existsSync(filePath)) {
    try { fs.unlinkSync(filePath) } catch { /* ignore */ }
  }

  item.deleteOne()
  await kit.save()
  return res.json({ deleted: true, headshotId, headshots: kit.headshots })
}

const saveStylePreset = async (req, res) => {
  const name = String(req.body.name || '').trim()
  const styleBrief = req.body.styleBrief
  const sourceUrl = String(req.body.sourceUrl || '').trim()

  if (!name || !styleBrief || typeof styleBrief !== 'object') {
    return res.status(400).json({ message: 'Provide a preset name and a valid styleBrief.' })
  }

  const kit = await getOrCreateKit(req.session.user.id)
  if ((kit.savedStyles || []).length >= MAX_SAVED_STYLES) {
    return res.status(400).json({ message: `Saved style limit reached (max ${MAX_SAVED_STYLES}).` })
  }

  kit.savedStyles.unshift({
    name,
    sourceUrl,
    styleBrief: {
      layout: String(styleBrief.layout || ''),
      subjectFraming: String(styleBrief.subjectFraming || ''),
      lighting: String(styleBrief.lighting || ''),
      colorPaletteHex: Array.isArray(styleBrief.colorPaletteHex) ? styleBrief.colorPaletteHex.slice(0, 5) : [],
      backgroundStyle: String(styleBrief.backgroundStyle || ''),
      typographyStyle: String(styleBrief.typographyStyle || ''),
      negativeSpaceZone: String(styleBrief.negativeSpaceZone || 'right'),
      moodKeywords: Array.isArray(styleBrief.moodKeywords) ? styleBrief.moodKeywords.slice(0, 5) : []
    }
  })
  await kit.save()

  return res.status(201).json({
    savedStyle: kit.savedStyles[0],
    savedStyles: kit.savedStyles
  })
}

const deleteStylePreset = async (req, res) => {
  const { styleId } = req.params
  const kit = await getOrCreateKit(req.session.user.id)
  const item = kit.savedStyles.id(styleId)
  if (!item) {
    return res.status(404).json({ message: 'Saved style not found.' })
  }

  item.deleteOne()
  await kit.save()
  return res.json({ deleted: true, styleId, savedStyles: kit.savedStyles })
}

module.exports = {
  CREATOR_KIT_DIR,
  getCreatorKit,
  addHeadshot,
  deleteHeadshot,
  saveStylePreset,
  deleteStylePreset
}
