const path = require('path')
const fs = require('fs')
const DownloadedClip = require('../models/downloadedClipModel')
const {
  isAllowedMediaUrl,
  detectMediaPlatform,
  downloadClip,
  deleteLocalClipFile
} = require('../adapters/mediaDownloader')

const CLIPS_DIR = path.join(__dirname, '..', 'uploads', 'clips')

const requestDownload = async (req, res) => {
  const { storyId, sourceUid = '', sourceUrl, title = '' } = req.body

  if (!sourceUrl || !String(sourceUrl).trim()) {
    return res.status(400).json({ message: 'sourceUrl is required.' })
  }

  const cleanUrl = String(sourceUrl).trim()
  if (!isAllowedMediaUrl(cleanUrl)) {
    return res.status(400).json({
      message: 'Only YouTube, Instagram, Facebook, X/Twitter, and TikTok URLs can be downloaded.'
    })
  }

  // Return existing ready clip if already downloaded
  const existing = await DownloadedClip.findOne({ sourceUrl: cleanUrl, status: 'ready' })
  if (existing) {
    return res.json(existing)
  }

  const clip = await DownloadedClip.create({
    storyId: storyId || undefined,
    userId: req.session.user.id,
    sourceUid: String(sourceUid || '').trim(),
    sourceUrl: cleanUrl,
    platform: detectMediaPlatform(cleanUrl),
    title: String(title || cleanUrl).trim().slice(0, 180),
    status: 'downloading'
  })

  try {
    const result = await downloadClip({ url: cleanUrl, title: clip.title })
    clip.fileName = result.fileName
    clip.localUrl = result.localUrl
    clip.fileSizeBytes = result.fileSizeBytes
    clip.status = 'ready'
    clip.error = ''
    await clip.save()
    return res.status(201).json(clip)
  } catch (err) {
    clip.status = 'failed'
    clip.error = err.stderr ? String(err.stderr).slice(0, 300) : (err.message || 'Download failed')
    await clip.save()
    return res.status(500).json({
      message: clip.error,
      clip
    })
  }
}

const listClips = async (req, res) => {
  const filter = {}
  if (req.query.storyId) {
    filter.storyId = req.query.storyId
  }
  const clips = await DownloadedClip.find(filter).sort({ createdAt: -1 }).limit(60).lean()
  return res.json(clips)
}

const serveClipFile = async (req, res) => {
  const clip = await DownloadedClip.findById(req.params.id).lean()
  if (!clip || !clip.fileName) {
    return res.status(404).json({ message: 'Clip file not found.' })
  }

  const safeName = path.basename(clip.fileName)
  const filePath = path.join(CLIPS_DIR, safeName)
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ message: 'Clip file missing on disk.' })
  }

  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
  res.setHeader('Accept-Ranges', 'bytes')
  res.setHeader('Cache-Control', 'public, max-age=3600')

  if (req.query.download === '1' || req.query.download === 'true') {
    return res.download(filePath, safeName)
  }

  res.type('video/mp4')
  return res.sendFile(filePath)
}

const deleteClip = async (req, res) => {
  const clip = await DownloadedClip.findByIdAndDelete(req.params.id)
  if (!clip) return res.status(404).json({ message: 'Clip not found.' })
  deleteLocalClipFile(clip.fileName)
  return res.json({ deleted: true, id: req.params.id })
}

module.exports = { requestDownload, listClips, serveClipFile, deleteClip }
