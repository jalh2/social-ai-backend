const path = require('path')
const fs = require('fs')
const CreatorKit = require('../models/creatorKitModel')
const { CREATOR_KIT_DIR } = require('./creatorKitController')
const {
  prepareSubject,
  applyAiTeardrop,
  enhancePhotoTo4k,
  buildCommentaryThumbnail,
  buildSplitThumbnail,
  listSavedThumbnails,
  deleteSavedThumbnail,
  THUMBNAILS_DIR
} = require('../services/thumbnailService')
const {
  extractStyleBrief,
  generateStyleThumbnail,
  suggestThumbnailHooks
} = require('../services/styleThumbnailService')

const processSubject = async (req, res) => {
  if (!req.file || !req.file.buffer) {
    return res.status(400).json({ message: 'Please upload a subject photo.' })
  }

  const removeBg = req.body.removeBg === 'true'
  const applyAiEffect = req.body.applyAiEffect === 'true'
  const customPrompt = req.body.customPrompt || ''

  const result = await prepareSubject({
    imageBuffer: req.file.buffer,
    mimeType: req.file.mimetype,
    removeBg,
    applyAiEffect,
    customPrompt
  })

  return res.json({
    mimeType: result.mimeType,
    dataUrl: result.dataUrl,
    warning: result.warning
  })
}

const aiTeardrop = async (req, res) => {
  if (!req.file || !req.file.buffer) {
    return res.status(400).json({ message: 'Please upload a subject photo.' })
  }

  const intensity = Number(req.body.intensity) || 0.8
  const result = await applyAiTeardrop({
    imageBuffer: req.file.buffer,
    mimeType: req.file.mimetype,
    intensity
  })

  return res.json({
    mimeType: result.mimeType,
    width: result.width,
    height: result.height,
    dataUrl: result.dataUrl,
    provider: result.provider,
    model: result.model
  })
}

const aiEnhance4k = async (req, res) => {
  if (!req.file || !req.file.buffer) {
    return res.status(400).json({ message: 'Please upload a photo to enhance to 4K.' })
  }

  const result = await enhancePhotoTo4k({
    imageBuffer: req.file.buffer,
    mimeType: req.file.mimetype
  })

  return res.json({
    mimeType: result.mimeType,
    width: result.width,
    height: result.height,
    dataUrl: result.dataUrl,
    provider: result.provider,
    model: result.model
  })
}

const generateThumbnail = async (req, res) => {
  if (!req.file || !req.file.buffer) {
    return res.status(400).json({ message: 'Please upload a subject photo.' })
  }

  const {
    caption = '',
    line1 = '',
    line2 = '',
    zoom = '1.15',
    offsetX = '0',
    offsetY = '0',
    textOffsetX = '0',
    textOffsetY = '0',
    textScale = '1',
    line2Color = '#EF1D26',
    removeBg = 'false',
    applyAiEffect = 'false',
    customPrompt = '',
    dramaticGrade = 'true',
    alreadyProcessed = 'false'
  } = req.body

  if (!String(caption).trim() && !String(line1).trim() && !String(line2).trim()) {
    return res.status(400).json({ message: 'Enter a caption (or Line 1 / Line 2).' })
  }

  let workingBuffer = req.file.buffer
  let aiWarning = ''

  if (alreadyProcessed !== 'true' && (removeBg === 'true' || applyAiEffect === 'true')) {
    const processed = await prepareSubject({
      imageBuffer: req.file.buffer,
      mimeType: req.file.mimetype,
      removeBg: removeBg === 'true',
      applyAiEffect: applyAiEffect === 'true',
      customPrompt
    })
    workingBuffer = processed.buffer
    aiWarning = processed.warning
  }

  const result = await buildCommentaryThumbnail({
    imageBuffer: workingBuffer,
    caption,
    line1,
    line2,
    zoom: Number(zoom) || 1.15,
    offsetX: Number(offsetX) || 0,
    offsetY: Number(offsetY) || 0,
    textOffsetX: Number(textOffsetX) || 0,
    textOffsetY: Number(textOffsetY) || 0,
    textScale: Number(textScale) || 1,
    line2Color,
    dramaticGrade: dramaticGrade !== 'false'
  })

  return res.status(201).json({
    ...result,
    aiWarning
  })
}

const generateSplitThumbnail = async (req, res) => {
  const file1 = req.files?.image1?.[0]
  const file2 = req.files?.image2?.[0]

  if (!file1?.buffer || !file2?.buffer) {
    return res.status(400).json({ message: 'Please upload both Left and Right subject photos.' })
  }

  const {
    line1 = 'THIS IS',
    line2 = 'SO BAD',
    zoom1 = '1.1',
    offsetX1 = '0',
    offsetY1 = '0',
    zoom2 = '1.1',
    offsetX2 = '0',
    offsetY2 = '0',
    textOffsetX = '0',
    textOffsetY = '0',
    textScale = '1',
    line2Color = '#EF1D26',
    showArrow = 'true',
    arrowX = '640',
    arrowY = '420',
    arrowAngle = '-35',
    arrowScale = '1',
    dramaticGrade = 'true'
  } = req.body

  if (!String(line1).trim() && !String(line2).trim()) {
    return res.status(400).json({ message: 'Enter a bottom caption (Part 1 or Part 2).' })
  }

  const result = await buildSplitThumbnail({
    imageBuffer1: file1.buffer,
    imageBuffer2: file2.buffer,
    line1,
    line2,
    zoom1: Number(zoom1) || 1.1,
    offsetX1: Number(offsetX1) || 0,
    offsetY1: Number(offsetY1) || 0,
    zoom2: Number(zoom2) || 1.1,
    offsetX2: Number(offsetX2) || 0,
    offsetY2: Number(offsetY2) || 0,
    textOffsetX: Number(textOffsetX) || 0,
    textOffsetY: Number(textOffsetY) || 0,
    textScale: Number(textScale) || 1,
    line2Color,
    showArrow: showArrow !== 'false',
    arrowX: Number(arrowX) || 640,
    arrowY: Number(arrowY) || 420,
    arrowAngle: Number(arrowAngle) || 0,
    arrowScale: Number(arrowScale) || 1,
    dramaticGrade: dramaticGrade !== 'false'
  })

  return res.status(201).json(result)
}

const listThumbnails = (req, res) => {
  return res.json(listSavedThumbnails())
}

const serveThumbnailFile = (req, res) => {
  const safe = path.basename(String(req.params.fileName || ''))
  const full = path.join(THUMBNAILS_DIR, safe)
  if (!safe || !fs.existsSync(full)) {
    return res.status(404).json({ message: 'Thumbnail not found.' })
  }
  if (req.query.download === '1' || req.query.download === 'true') {
    return res.download(full, safe)
  }
  const ext = path.extname(safe).toLowerCase()
  if (ext === '.jpg' || ext === '.jpeg') res.type('image/jpeg')
  else if (ext === '.webp') res.type('image/webp')
  else res.type('image/png')
  return res.sendFile(full)
}

const extractStyle = async (req, res) => {
  const imageBuffer = req.file?.buffer || null
  const mimeType = req.file?.mimetype || 'image/jpeg'
  const youtubeUrl = String(req.body.youtubeUrl || '').trim()

  if (!imageBuffer && !youtubeUrl) {
    return res.status(400).json({ message: 'Upload a style reference image or paste a YouTube URL.' })
  }

  const result = await extractStyleBrief({ imageBuffer, mimeType, youtubeUrl })
  return res.json({
    styleBrief: result.styleBrief,
    sourceUrl: result.sourceUrl,
    referencePreviewDataUrl: result.referencePreviewDataUrl
  })
}

const generateStyleMatch = async (req, res) => {
  const styleRefFile = req.files?.styleRef?.[0] || null
  const uploadedAssets = req.files?.creatorAssets || []
  const youtubeUrl = String(req.body.youtubeUrl || '').trim()

  let parsedBrief = null
  if (req.body.styleBrief) {
    try {
      parsedBrief = typeof req.body.styleBrief === 'string'
        ? JSON.parse(req.body.styleBrief)
        : req.body.styleBrief
    } catch {
      return res.status(400).json({ message: 'Invalid styleBrief JSON.' })
    }
  }

  // Combine uploaded creator assets with any selected Creator Kit headshot IDs (up to 3 total)
  const creatorAssets = uploadedAssets.map(f => ({
    buffer: f.buffer,
    mimeType: f.mimetype || 'image/jpeg'
  }))

  let kitIds = []
  if (req.body.creatorKitIds) {
    try {
      const parsed = typeof req.body.creatorKitIds === 'string'
        ? JSON.parse(req.body.creatorKitIds)
        : req.body.creatorKitIds
      if (Array.isArray(parsed)) kitIds = parsed.map(String)
    } catch {
      // ignore invalid JSON
    }
  }

  if (kitIds.length > 0 && creatorAssets.length < 3) {
    const kit = await CreatorKit.findOne({ userId: req.session.user.id }).lean()
    if (kit && Array.isArray(kit.headshots)) {
      for (const hid of kitIds) {
        if (creatorAssets.length >= 3) break
        const found = kit.headshots.find(h => String(h._id) === hid)
        if (!found) continue
        const fullPath = path.join(CREATOR_KIT_DIR, path.basename(found.fileName))
        if (fs.existsSync(fullPath)) {
          creatorAssets.push({
            buffer: fs.readFileSync(fullPath),
            mimeType: found.mimeType || 'image/jpeg'
          })
        }
      }
    }
  }

  const result = await generateStyleThumbnail({
    styleRefBuffer: styleRefFile?.buffer || null,
    styleRefMime: styleRefFile?.mimetype || 'image/jpeg',
    youtubeUrl,
    styleBrief: parsedBrief,
    creatorAssets,
    headline: req.body.headline || '',
    line1: req.body.line1 || '',
    line2: req.body.line2 || '',
    aspectRatio: req.body.aspectRatio === '9:16' ? '9:16' : '16:9',
    textMode: req.body.textMode === 'clean_plate' ? 'clean_plate' : 'baked',
    variationCount: Number(req.body.variationCount) || 1,
    accentColor: req.body.accentColor || '',
    extraNotes: req.body.extraNotes || ''
  })

  return res.status(201).json(result)
}

const suggestHooks = async (req, res) => {
  const { scriptId = null, viralScriptId = null, topic = '' } = req.body || {}
  const result = await suggestThumbnailHooks({
    scriptId,
    viralScriptId,
    topic,
    userId: req.session.user.id
  })
  return res.json(result)
}

const removeThumbnail = (req, res) => {
  const deleted = deleteSavedThumbnail(req.params.fileName)
  if (!deleted) return res.status(404).json({ message: 'Thumbnail not found.' })
  return res.json({ deleted: true, fileName: req.params.fileName })
}

module.exports = {
  processSubject,
  aiTeardrop,
  aiEnhance4k,
  generateThumbnail,
  generateSplitThumbnail,
  extractStyle,
  generateStyleMatch,
  suggestHooks,
  listThumbnails,
  serveThumbnailFile,
  removeThumbnail
}
