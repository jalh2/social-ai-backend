const path = require('path')
const fs = require('fs')
const {
  prepareSubject,
  buildCommentaryThumbnail,
  buildSplitThumbnail,
  listSavedThumbnails,
  deleteSavedThumbnail,
  THUMBNAILS_DIR
} = require('../services/thumbnailService')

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
  res.type('image/png')
  return res.sendFile(full)
}

const removeThumbnail = (req, res) => {
  const deleted = deleteSavedThumbnail(req.params.fileName)
  if (!deleted) return res.status(404).json({ message: 'Thumbnail not found.' })
  return res.json({ deleted: true, fileName: req.params.fileName })
}

module.exports = {
  processSubject,
  generateThumbnail,
  generateSplitThumbnail,
  listThumbnails,
  serveThumbnailFile,
  removeThumbnail
}
