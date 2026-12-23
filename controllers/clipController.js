const path = require('path')
const fs = require('fs')
const DownloadedClip = require('../models/downloadedClipModel')
const StoryProject = require('../models/storyProjectModel')
const { normalizeMediaSourceUrl } = require('../utils/handleValidator')
const {
  DEFAULT_REACTION_CLIP_SEC,
  MAX_REACTION_CLIP_SEC,
  normalizeClipSection
} = require('../utils/clipSection')
const {
  CLIPS_DIR,
  isAllowedMediaUrl,
  isSafePublicImageUrl,
  detectMediaPlatform,
  downloadClip,
  deleteLocalClipFile
} = require('../adapters/mediaDownloader')

// Deduplicates concurrent download requests for the exact same normalized URL
const inFlightDownloads = new Map()

const hasLocalClipFile = (clip) => {
  if (!clip || !clip.fileName) return false
  const filePath = path.join(CLIPS_DIR, path.basename(clip.fileName))
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).size > 0
  } catch {
    return false
  }
}

const inferMimeType = (clip) => {
  if (clip?.mimeType) return clip.mimeType
  const ext = path.extname(String(clip?.fileName || '')).toLowerCase()
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  if (ext === '.png') return 'image/png'
  if (ext === '.webp') return 'image/webp'
  return 'video/mp4'
}

const enrichFromStoryItem = async ({ storyId, sourceUid, normalizedUrl }) => {
  if (!storyId) return null
  try {
    const story = await StoryProject.findById(storyId).select('items').lean()
    if (!story || !Array.isArray(story.items)) return null
    return (
      story.items.find(it => (sourceUid && it.uid === sourceUid)) ||
      story.items.find(it => normalizeMediaSourceUrl(it.url) === normalizedUrl) ||
      null
    )
  } catch {
    return null
  }
}

const executeClipDownload = async ({
  existingDoc = null,
  storyId,
  userId,
  sourceUid = '',
  cleanUrl,
  normalizedUrl,
  directMediaUrl = '',
  thumbnailUrl = '',
  mediaType = '',
  preferImage = false,
  allowImageFallback = false,
  title = '',
  clipStartSec = null,
  clipEndSec = null,
  sectionKey = 'full'
}) => {
  const dedupKey = `${normalizedUrl || cleanUrl}::${preferImage ? 'image' : 'media'}::${sectionKey}`
  if (inFlightDownloads.has(dedupKey)) {
    return inFlightDownloads.get(dedupKey)
  }

  const taskPromise = (async () => {
    let clip = existingDoc
    if (clip) {
      clip.status = 'downloading'
      clip.error = ''
      if (directMediaUrl) clip.directMediaUrl = directMediaUrl
      if (thumbnailUrl) clip.thumbnailUrl = thumbnailUrl
      if (mediaType) clip.mediaType = mediaType
      clip.normalizedUrl = normalizedUrl
      clip.clipStartSec = clipStartSec
      clip.clipEndSec = clipEndSec
      clip.sectionKey = sectionKey
      await clip.save()
    } else {
      clip = await DownloadedClip.create({
        storyId: storyId || undefined,
        userId,
        sourceUid: String(sourceUid || '').trim(),
        sourceUrl: cleanUrl,
        normalizedUrl,
        directMediaUrl,
        thumbnailUrl,
        mediaType,
        platform: detectMediaPlatform(cleanUrl || directMediaUrl),
        assetKind: preferImage || mediaType === 'image' || mediaType === 'carousel' ? 'image' : 'video',
        title: String(title || cleanUrl).trim().slice(0, 180),
        clipStartSec,
        clipEndSec,
        sectionKey,
        status: 'downloading'
      })
    }

    try {
      const result = await downloadClip({
        url: cleanUrl,
        title: clip.title,
        directMediaUrl,
        thumbnailUrl,
        mediaType,
        preferImage,
        allowImageFallback,
        clipStartSec,
        clipEndSec
      })
      clip.fileName = result.fileName
      clip.localUrl = result.localUrl
      clip.fileSizeBytes = result.fileSizeBytes
      clip.assetKind = result.assetKind || 'video'
      clip.mimeType = result.mimeType || 'video/mp4'
      if (typeof result.clipStartSec === 'number') clip.clipStartSec = result.clipStartSec
      if (typeof result.clipEndSec === 'number') clip.clipEndSec = result.clipEndSec
      if (result.sectionKey) clip.sectionKey = result.sectionKey
      clip.status = 'ready'
      clip.error = ''
      await clip.save()
      return { ok: true, clip }
    } catch (err) {
      clip.status = 'failed'
      clip.error = String(err.message || 'Download failed').slice(0, 300)
      await clip.save()
      return { ok: false, clip, statusCode: err.statusCode || 500 }
    }
  })()

  inFlightDownloads.set(dedupKey, taskPromise)
  try {
    return await taskPromise
  } finally {
    inFlightDownloads.delete(dedupKey)
  }
}

const requestDownload = async (req, res) => {
  const {
    storyId,
    sourceUid = '',
    sourceUrl,
    title = '',
    directMediaUrl: rawDirectMediaUrl = '',
    thumbnailUrl: rawThumbnailUrl = '',
    mediaType: rawMediaType = '',
    preferImage = false,
    allowImageFallback = false,
    clipStartSec: rawStartSec = null,
    clipEndSec: rawEndSec = null
  } = req.body || {}

  if (!sourceUrl || !String(sourceUrl).trim()) {
    return res.status(400).json({ message: 'sourceUrl is required.' })
  }

  const cleanUrl = String(sourceUrl).trim()
  const normalizedUrl = normalizeMediaSourceUrl(cleanUrl)
  const isImageRequest = Boolean(preferImage) || ['image', 'carousel'].includes(String(rawMediaType || '').toLowerCase())
  const targetAssetKind = isImageRequest ? 'image' : 'video'

  if (!isAllowedMediaUrl(cleanUrl) && !(isImageRequest && isSafePublicImageUrl(cleanUrl))) {
    return res.status(400).json({
      message: 'Only YouTube, Instagram, Facebook, X/Twitter, and TikTok URLs can be downloaded.'
    })
  }

  const resolvedSection = isImageRequest
    ? { clipStartSec: null, clipEndSec: null, sectionKey: 'image' }
    : normalizeClipSection({
        startSec: rawStartSec,
        endSec: rawEndSec,
        defaultDurationSec: DEFAULT_REACTION_CLIP_SEC,
        maxDurationSec: MAX_REACTION_CLIP_SEC,
        enforceDefault: true
      })

  const urlMatchClause = [
    ...(normalizedUrl ? [{ normalizedUrl }] : []),
    { sourceUrl: cleanUrl }
  ]

  const sectionFilter = isImageRequest
    ? {}
    : { sectionKey: resolvedSection.sectionKey }

  // Return existing ready clip ONLY if it matches the requested assetKind + sectionKey AND file exists on disk
  const existingReady = await DownloadedClip.findOne({
    $or: urlMatchClause,
    assetKind: targetAssetKind,
    ...sectionFilter,
    status: 'ready'
  }).sort({ updatedAt: -1 })

  if (existingReady && hasLocalClipFile(existingReady)) {
    return res.json(existingReady)
  }

  // Reuse an existing failed/stale record of the SAME assetKind + sectionKey so Clips Library stays clean without duplicates
  const existingSameKind = existingReady || await DownloadedClip.findOne({
    $or: urlMatchClause,
    assetKind: targetAssetKind,
    ...sectionFilter
  }).sort({ updatedAt: -1 })

  // Enrich missing directMediaUrl / thumbnailUrl / mediaType from StoryProject if available
  let directMediaUrl = String(rawDirectMediaUrl || existingSameKind?.directMediaUrl || '').trim()
  let thumbnailUrl = String(rawThumbnailUrl || existingSameKind?.thumbnailUrl || '').trim()
  let mediaType = String(rawMediaType || existingSameKind?.mediaType || '').trim()

  if ((!directMediaUrl || !mediaType) && storyId) {
    const storyItem = await enrichFromStoryItem({ storyId, sourceUid, normalizedUrl })
    if (storyItem) {
      if (!directMediaUrl && storyItem.mediaUrl) directMediaUrl = storyItem.mediaUrl
      if (!thumbnailUrl && storyItem.thumbnailUrl) thumbnailUrl = storyItem.thumbnailUrl
      if (!mediaType && storyItem.mediaType) mediaType = storyItem.mediaType
    }
  }

  const outcome = await executeClipDownload({
    existingDoc: existingSameKind || null,
    storyId,
    userId: req.session.user.id,
    sourceUid,
    cleanUrl,
    normalizedUrl,
    directMediaUrl,
    thumbnailUrl,
    mediaType,
    preferImage: isImageRequest,
    allowImageFallback: isImageRequest ? true : Boolean(allowImageFallback),
    title: title || existingSameKind?.title || cleanUrl,
    clipStartSec: resolvedSection.clipStartSec,
    clipEndSec: resolvedSection.clipEndSec,
    sectionKey: resolvedSection.sectionKey
  })

  if (!outcome.ok) {
    return res.status(outcome.statusCode).json({
      message: outcome.clip.error,
      clip: outcome.clip
    })
  }

  return res.status(existingSameKind ? 200 : 201).json(outcome.clip)
}

const retryDownload = async (req, res) => {
  const clip = await DownloadedClip.findById(req.params.id)
  if (!clip) {
    return res.status(404).json({ message: 'Clip record not found.' })
  }

  const cleanUrl = String(clip.sourceUrl || '').trim()
  const normalizedUrl = clip.normalizedUrl || normalizeMediaSourceUrl(cleanUrl)

  let directMediaUrl = clip.directMediaUrl || ''
  let thumbnailUrl = clip.thumbnailUrl || ''
  let mediaType = clip.mediaType || ''

  if ((!directMediaUrl || !mediaType) && clip.storyId) {
    const storyItem = await enrichFromStoryItem({
      storyId: clip.storyId,
      sourceUid: clip.sourceUid,
      normalizedUrl
    })
    if (storyItem) {
      if (!directMediaUrl && storyItem.mediaUrl) directMediaUrl = storyItem.mediaUrl
      if (!thumbnailUrl && storyItem.thumbnailUrl) thumbnailUrl = storyItem.thumbnailUrl
      if (!mediaType && storyItem.mediaType) mediaType = storyItem.mediaType
    }
  }

  const retrySection = clip.assetKind === 'image'
    ? { clipStartSec: null, clipEndSec: null, sectionKey: 'image' }
    : normalizeClipSection({
        startSec: req.body?.clipStartSec ?? clip.clipStartSec,
        endSec: req.body?.clipEndSec ?? clip.clipEndSec,
        defaultDurationSec: DEFAULT_REACTION_CLIP_SEC,
        maxDurationSec: MAX_REACTION_CLIP_SEC,
        enforceDefault: true
      })

  const outcome = await executeClipDownload({
    existingDoc: clip,
    storyId: clip.storyId,
    userId: req.session.user.id,
    sourceUid: clip.sourceUid,
    cleanUrl,
    normalizedUrl,
    directMediaUrl,
    thumbnailUrl,
    mediaType,
    preferImage: clip.assetKind === 'image',
    allowImageFallback: clip.assetKind === 'image',
    title: clip.title || cleanUrl,
    clipStartSec: retrySection.clipStartSec,
    clipEndSec: retrySection.clipEndSec,
    sectionKey: retrySection.sectionKey
  })

  if (!outcome.ok) {
    return res.status(outcome.statusCode).json({
      message: outcome.clip.error,
      clip: outcome.clip
    })
  }

  return res.json(outcome.clip)
}

const listClips = async (req, res) => {
  const filter = {}
  if (req.query.storyId) {
    filter.storyId = req.query.storyId
  }
  const clips = await DownloadedClip.find(filter).sort({ createdAt: -1 }).limit(60).lean()

  // Reflect actual disk presence so wiped ephemeral container files never masquerade as playable
  const now = Date.now()
  const checked = clips.map(c => {
    if (c.status === 'ready' && !hasLocalClipFile(c)) {
      return {
        ...c,
        status: 'failed',
        error: 'Local media file was cleared after a server restart. Click Retry to re-download.'
      }
    }
    if (
      c.status === 'downloading' &&
      now - new Date(c.updatedAt || c.createdAt || 0).getTime() > 3 * 60 * 1000
    ) {
      return {
        ...c,
        status: 'failed',
        error: 'Download was interrupted by a server timeout or restart. Click Retry to re-download.'
      }
    }
    return c
  })

  return res.json(checked)
}

const serveClipFile = async (req, res) => {
  const clip = await DownloadedClip.findById(req.params.id)
  if (!clip) {
    return res.status(404).json({ message: 'Clip record not found.' })
  }

  let safeName = clip.fileName ? path.basename(clip.fileName) : ''
  let filePath = safeName ? path.join(CLIPS_DIR, safeName) : ''

  // Transparently auto-restore clip on demand if ephemeral container disk was cleared on Render restart
  if ((!safeName || !fs.existsSync(filePath)) && clip.sourceUrl) {
    const cleanUrl = String(clip.sourceUrl).trim()
    const restoreSection = clip.assetKind === 'image'
      ? { clipStartSec: null, clipEndSec: null, sectionKey: 'image' }
      : normalizeClipSection({
          startSec: clip.clipStartSec,
          endSec: clip.clipEndSec,
          defaultDurationSec: DEFAULT_REACTION_CLIP_SEC,
          maxDurationSec: MAX_REACTION_CLIP_SEC,
          enforceDefault: true
        })
    const outcome = await executeClipDownload({
      existingDoc: clip,
      storyId: clip.storyId,
      userId: clip.userId || req.session?.user?.id,
      sourceUid: clip.sourceUid,
      cleanUrl,
      normalizedUrl: clip.normalizedUrl || normalizeMediaSourceUrl(cleanUrl),
      directMediaUrl: clip.directMediaUrl || '',
      thumbnailUrl: clip.thumbnailUrl || '',
      mediaType: clip.mediaType || '',
      preferImage: clip.assetKind === 'image',
      allowImageFallback: clip.assetKind === 'image',
      title: clip.title || cleanUrl,
      clipStartSec: restoreSection.clipStartSec,
      clipEndSec: restoreSection.clipEndSec,
      sectionKey: restoreSection.sectionKey
    })

    if (outcome.ok && outcome.clip?.fileName) {
      safeName = path.basename(outcome.clip.fileName)
      filePath = path.join(CLIPS_DIR, safeName)
    }
  }

  if (!safeName || !fs.existsSync(filePath)) {
    return res.status(404).json({
      message: clip.error || 'Clip file missing on disk. Click Retry in Clips Library to re-download.'
    })
  }

  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
  res.setHeader('Accept-Ranges', 'bytes')
  res.setHeader('Cache-Control', 'public, max-age=3600')

  if (req.query.download === '1' || req.query.download === 'true') {
    return res.download(filePath, safeName)
  }

  res.type(inferMimeType(clip))
  return res.sendFile(filePath)
}

const uploadClipFile = async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ message: 'Please select an MP4, WebM, MOV, or image file to upload.' })
  }

  const fileName = path.basename(req.file.filename)
  const mimeType = String(req.file.mimetype || 'video/mp4').toLowerCase()
  const isImage = mimeType.startsWith('image/')
  const localUrl = `/uploads/clips/${encodeURIComponent(fileName)}`
  const fileSizeBytes = Number(req.file.size || 0)

  const parsedUploadSection = isImage
    ? { clipStartSec: null, clipEndSec: null, sectionKey: 'image', hasSection: false }
    : normalizeClipSection({
        startSec: req.body?.clipStartSec,
        endSec: req.body?.clipEndSec,
        defaultDurationSec: DEFAULT_REACTION_CLIP_SEC,
        maxDurationSec: MAX_REACTION_CLIP_SEC,
        enforceDefault: false
      })

  // Case A: Attaching a local file to an existing (failed) clip record (`POST /api/clips/:id/upload`)
  if (req.params.id) {
    const existing = await DownloadedClip.findById(req.params.id)
    if (!existing) {
      deleteLocalClipFile(fileName)
      return res.status(404).json({ message: 'Clip record not found.' })
    }
    if (existing.fileName && existing.fileName !== fileName) {
      deleteLocalClipFile(existing.fileName)
    }
    existing.fileName = fileName
    existing.localUrl = localUrl
    existing.fileSizeBytes = fileSizeBytes
    existing.assetKind = isImage ? 'image' : 'video'
    existing.mimeType = mimeType
    if (parsedUploadSection.hasSection) {
      existing.clipStartSec = parsedUploadSection.clipStartSec
      existing.clipEndSec = parsedUploadSection.clipEndSec
      existing.sectionKey = parsedUploadSection.sectionKey
    }
    existing.status = 'ready'
    existing.error = ''
    if (req.body?.title && String(req.body.title).trim()) {
      existing.title = String(req.body.title).trim().slice(0, 180)
    }
    await existing.save()
    return res.json(existing)
  }

  // Case B: Uploading a brand-new standalone clip OR syncing a trimmed clip from local-clipper.js (`POST /api/clips/upload`)
  const rawTitle = String(req.body?.title || req.file.originalname || 'Uploaded clip')
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .trim()
    .slice(0, 180)
  const rawSourceUrl = String(req.body?.sourceUrl || '').trim() || localUrl
  const normalizedUrl = rawSourceUrl.startsWith('http') ? normalizeMediaSourceUrl(rawSourceUrl) : ''
  const targetSectionKey = parsedUploadSection.hasSection ? parsedUploadSection.sectionKey : (isImage ? 'image' : 'full')

  // Upsert matching record for the exact same URL + assetKind + sectionKey so Local Companion downloads
  // cleanly heal failed records and avoid duplicates in Clips Library.
  if (rawSourceUrl.startsWith('http')) {
    const existingMatch = await DownloadedClip.findOne({
      $or: [
        ...(normalizedUrl ? [{ normalizedUrl }] : []),
        { sourceUrl: rawSourceUrl }
      ],
      assetKind: isImage ? 'image' : 'video',
      sectionKey: targetSectionKey
    }).sort({ updatedAt: -1 })

    if (existingMatch) {
      if (existingMatch.fileName && existingMatch.fileName !== fileName) {
        deleteLocalClipFile(existingMatch.fileName)
      }
      if (req.body?.storyId) existingMatch.storyId = req.body.storyId
      if (req.body?.sourceUid) existingMatch.sourceUid = String(req.body.sourceUid).trim()
      if (req.body?.thumbnailUrl) existingMatch.thumbnailUrl = String(req.body.thumbnailUrl).trim()
      if (req.body?.mediaType) existingMatch.mediaType = String(req.body.mediaType).trim()
      existingMatch.normalizedUrl = normalizedUrl
      existingMatch.title = rawTitle || existingMatch.title || 'Uploaded clip'
      existingMatch.fileName = fileName
      existingMatch.localUrl = localUrl
      existingMatch.fileSizeBytes = fileSizeBytes
      existingMatch.mimeType = mimeType
      existingMatch.clipStartSec = parsedUploadSection.clipStartSec
      existingMatch.clipEndSec = parsedUploadSection.clipEndSec
      existingMatch.sectionKey = targetSectionKey
      existingMatch.status = 'ready'
      existingMatch.error = ''
      await existingMatch.save()
      return res.status(200).json(existingMatch)
    }
  }

  const created = await DownloadedClip.create({
    storyId: req.body?.storyId || undefined,
    userId: req.session.user.id,
    sourceUid: String(req.body?.sourceUid || '').trim(),
    sourceUrl: rawSourceUrl,
    normalizedUrl,
    thumbnailUrl: String(req.body?.thumbnailUrl || '').trim(),
    mediaType: String(req.body?.mediaType || '').trim(),
    platform: rawSourceUrl.startsWith('http') ? detectMediaPlatform(rawSourceUrl) : 'video',
    assetKind: isImage ? 'image' : 'video',
    mimeType,
    title: rawTitle || 'Uploaded clip',
    fileName,
    localUrl,
    fileSizeBytes,
    clipStartSec: parsedUploadSection.clipStartSec,
    clipEndSec: parsedUploadSection.clipEndSec,
    sectionKey: targetSectionKey,
    status: 'ready',
    error: ''
  })

  return res.status(201).json(created)
}

const deleteClip = async (req, res) => {
  const clip = await DownloadedClip.findByIdAndDelete(req.params.id)
  if (!clip) return res.status(404).json({ message: 'Clip not found.' })
  deleteLocalClipFile(clip.fileName)
  return res.json({ deleted: true, id: req.params.id })
}

module.exports = {
  hasLocalClipFile,
  requestDownload,
  retryDownload,
  uploadClipFile,
  listClips,
  serveClipFile,
  deleteClip
}
