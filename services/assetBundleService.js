const path = require('path')
const fs = require('fs')
const archiver = require('archiver')
const DownloadedClip = require('../models/downloadedClipModel')
const StoryProject = require('../models/storyProjectModel')
const { normalizeMediaSourceUrl, mapWithConcurrency } = require('../utils/handleValidator')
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
  downloadClip
} = require('../adapters/mediaDownloader')

const BUNDLES_DIR = path.join(__dirname, '..', 'uploads', 'script-bundles')

const slugify = (str = 'asset', maxLen = 48) =>
  String(str || 'asset')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen) || 'asset'

const pad2 = (n) => String(n).padStart(2, '0')

const buildScriptMarkdown = (script) => {
  const lines = [
    `# ${script.title}`,
    script.subtitle ? `**${script.subtitle}**` : '',
    script.topicMeta ? `*${script.topicMeta}*` : '',
    '',
    `*How to use:* ${script.howToUse || ''}${script.hardRules ? ` **HARD RULES:** ${script.hardRules}` : ''}`,
    ''
  ]

  ;(script.beats || []).forEach(b => {
    const videoAssets = (b.assets || []).filter(a => a.tag === 'VIDEO')
    const otherAssets = (b.assets || []).filter(a => a.tag !== 'VIDEO')

    lines.push(`## ${b.beatNumber}. ${b.heading}`)
    lines.push('')
    lines.push('**[ON-CAMERA SCRIPT SETUP]**')
    lines.push(b.informationBlock || '')
    lines.push('')

    if (videoAssets.length > 0) {
      videoAssets.forEach((va, vIdx) => {
        lines.push(`### 🎬 CLIP & REACTION SECTION${videoAssets.length > 1 ? ` #${vIdx + 1}` : ''}`)
        lines.push(`- **Clip Example:** ${va.content}`)
        if (va.sourceUrl) lines.push(`- **Clip Source:** ${va.sourceUrl}`)
        if (va.reactionCue) lines.push(`- **Reaction Cue:** ${va.reactionCue}`)
        lines.push('')
      })
    }

    if (otherAssets.length > 0) {
      lines.push('**SUPPORTING ASSETS & CITATIONS:**')
      otherAssets.forEach(a => {
        if (a.tag === 'SOURCE') {
          lines.push(`- Source: ${a.sourceUrl || a.content}`)
        } else {
          lines.push(`- [${a.tag}] ${a.content}`)
        }
      })
      lines.push('')
    }

    lines.push(`**${b.commentaryCue || ''}**`)
    if (b.creatorCommentary) {
      lines.push(`> Creator Notes: ${b.creatorCommentary}`)
    }
    lines.push('')
  })

  if ((script.prePublishChecklist || []).length > 0) {
    lines.push('## PRE-PUBLISH CHECKLIST')
    script.prePublishChecklist.forEach(c => {
      lines.push(`- [${c.checked ? 'x' : ' '}] ${c.text}`)
    })
  }

  return lines.join('\n')
}

const buildOverlayTextCards = (script) => {
  const lines = [`OVERLAY TEXT CARDS — ${script.title}`, '='.repeat(60), '']
  ;(script.beats || []).forEach(b => {
    const textAssets = (b.assets || []).filter(a => a.tag === 'TEXT')
    if (!textAssets.length) return
    lines.push(`BEAT ${pad2(b.beatNumber)}: ${b.heading}`)
    textAssets.forEach((a, i) => {
      lines.push(`  ${i + 1}. ${a.content}`)
    })
    lines.push('')
  })
  return lines.join('\n')
}

const looksLikeExplicitVideoUrl = (rawUrl = '') => {
  const lower = String(rawUrl || '').toLowerCase()
  return (
    lower.includes('youtube.com/watch') ||
    lower.includes('youtube.com/shorts') ||
    lower.includes('youtu.be/') ||
    lower.includes('tiktok.com/') ||
    lower.includes('/reel/') ||
    lower.includes('fb.watch')
  )
}

const prepareScriptAssetsFolder = async ({ script, userId }) => {
  const folderName = `${slugify(script.title, 44)}-assets`
  const bundleDir = path.join(BUNDLES_DIR, folderName)
  fs.mkdirSync(bundleDir, { recursive: true })

  // 1. Write script & overlay text cards into the folder
  fs.writeFileSync(path.join(bundleDir, '00-SCRIPT.md'), buildScriptMarkdown(script), 'utf8')
  fs.writeFileSync(path.join(bundleDir, '00-OVERLAY-TEXT-CARDS.txt'), buildOverlayTextCards(script), 'utf8')

  // Load StoryProject items so beat assets inherit scraped mediaUrl, thumbnailUrl, and mediaType
  const storyByUid = new Map()
  const storyByUrl = new Map()
  if (script.storyId) {
    const story = await StoryProject.findById(script.storyId).select('items').lean().catch(() => null)
    for (const item of (story?.items || [])) {
      if (item.uid) storyByUid.set(item.uid, item)
      const norm = normalizeMediaSourceUrl(item.url)
      if (norm) storyByUrl.set(norm, item)
    }
  }

  // 2. Collect unique downloadable media assets across all beats
  const seenKeys = new Set()
  const downloadQueue = []
  const skippedCitations = []

  ;(script.beats || []).forEach(beat => {
    ;(beat.assets || []).forEach((asset, assetIdx) => {
      const candidateUrl = String(asset.sourceUrl || '').trim()
      const matchedItem =
        (asset.sourceUid && storyByUid.get(asset.sourceUid)) ||
        (candidateUrl && storyByUrl.get(normalizeMediaSourceUrl(candidateUrl))) ||
        null

      const effectiveUrl = candidateUrl || matchedItem?.url || ''
      if (!effectiveUrl) return

      const normalizedUrl = normalizeMediaSourceUrl(effectiveUrl)
      const itemMediaType = String(matchedItem?.mediaType || '').toLowerCase()
      const directMediaUrl = matchedItem?.mediaUrl || ''
      const thumbnailUrl = matchedItem?.thumbnailUrl || ''
      const wantsImage = asset.tag === 'IMAGE' || itemMediaType === 'image' || itemMediaType === 'carousel'

      // Only download explicit VIDEO or IMAGE assets — treat SOURCE/NOTE links as citations so we don't download full videos for every citation
      if (asset.tag !== 'VIDEO' && asset.tag !== 'IMAGE') {
        if (asset.tag === 'SOURCE') {
          skippedCitations.push({
            beatNumber: beat.beatNumber,
            beatHeading: beat.heading,
            sourceUrl: effectiveUrl,
            status: 'citation_only'
          })
        }
        return
      }
      if (itemMediaType === 'article' && !looksLikeExplicitVideoUrl(effectiveUrl)) {
        if (asset.tag === 'IMAGE' && thumbnailUrl && isSafePublicImageUrl(thumbnailUrl)) {
          // Allow downloading the article's featured image when explicitly tagged [IMAGE]
        } else {
          skippedCitations.push({
            beatNumber: beat.beatNumber,
            beatHeading: beat.heading,
            sourceUrl: effectiveUrl,
            status: 'citation_only'
          })
          return
        }
      }

      if (!isAllowedMediaUrl(effectiveUrl) && !(wantsImage && isSafePublicImageUrl(thumbnailUrl || effectiveUrl))) {
        return
      }

      const dedupSection = wantsImage
        ? { clipStartSec: null, clipEndSec: null, sectionKey: 'image' }
        : normalizeClipSection({
            startSec: asset.clipStartSec,
            endSec: asset.clipEndSec,
            durationSec: matchedItem?.durationSec || 0,
            defaultDurationSec: DEFAULT_REACTION_CLIP_SEC,
            maxDurationSec: MAX_REACTION_CLIP_SEC,
            enforceDefault: true
          })

      const dedupKey = `${normalizedUrl || effectiveUrl}::${wantsImage ? 'img' : 'vid'}::${dedupSection.sectionKey}`
      if (seenKeys.has(dedupKey)) return
      seenKeys.add(dedupKey)

      const platform = detectMediaPlatform(effectiveUrl || directMediaUrl)
      const rangeSuffix = wantsImage ? '' : `-${dedupSection.sectionKey}s`
      const baseDescriptive = `beat-${pad2(beat.beatNumber)}-${slugify(beat.heading, 34)}-${platform}${rangeSuffix}`

      downloadQueue.push({
        beatNumber: beat.beatNumber,
        beatHeading: beat.heading,
        assetIndex: assetIdx,
        assetTag: asset.tag,
        sourceUid: asset.sourceUid || matchedItem?.uid || '',
        sourceUrl: effectiveUrl,
        normalizedUrl,
        directMediaUrl,
        thumbnailUrl,
        mediaType: itemMediaType,
        preferImage: wantsImage,
        platform,
        clipStartSec: dedupSection.clipStartSec,
        clipEndSec: dedupSection.clipEndSec,
        sectionKey: dedupSection.sectionKey,
        baseDescriptive
      })
    })
  })

  // 3. Download (or reuse already downloaded) assets with bounded concurrency (3 parallel workers)
  const downloadedResults = await mapWithConcurrency(downloadQueue, 3, async (job) => {
    try {
      const expectedAssetKind = job.preferImage ? 'image' : 'video'
      let existing = await DownloadedClip.findOne({
        $or: [
          ...(job.normalizedUrl ? [{ normalizedUrl: job.normalizedUrl }] : []),
          { sourceUrl: job.sourceUrl }
        ],
        assetKind: expectedAssetKind,
        ...(job.preferImage ? {} : { sectionKey: job.sectionKey }),
        status: 'ready'
      }).sort({ updatedAt: -1 })

      let sourceFilePath = existing?.fileName ? path.join(CLIPS_DIR, path.basename(existing.fileName)) : ''

      if (!sourceFilePath || !fs.existsSync(sourceFilePath)) {
        const result = await downloadClip({
          url: job.sourceUrl,
          title: `beat-${pad2(job.beatNumber)}-${job.beatHeading}`,
          directMediaUrl: job.directMediaUrl,
          thumbnailUrl: job.thumbnailUrl,
          mediaType: job.mediaType,
          preferImage: job.preferImage,
          allowImageFallback: Boolean(job.preferImage),
          clipStartSec: job.clipStartSec,
          clipEndSec: job.clipEndSec
        })

        if (existing) {
          existing.fileName = result.fileName
          existing.localUrl = result.localUrl
          existing.fileSizeBytes = result.fileSizeBytes
          existing.assetKind = result.assetKind || 'video'
          existing.mimeType = result.mimeType || 'video/mp4'
          existing.clipStartSec = job.clipStartSec
          existing.clipEndSec = job.clipEndSec
          existing.sectionKey = job.sectionKey
          existing.status = 'ready'
          existing.error = ''
          await existing.save()
        } else {
          existing = await DownloadedClip.create({
            storyId: script.storyId,
            userId,
            sourceUid: job.sourceUid,
            sourceUrl: job.sourceUrl,
            normalizedUrl: job.normalizedUrl,
            directMediaUrl: job.directMediaUrl,
            thumbnailUrl: job.thumbnailUrl,
            mediaType: job.mediaType,
            platform: job.platform,
            assetKind: result.assetKind || 'video',
            mimeType: result.mimeType || 'video/mp4',
            title: `Beat ${job.beatNumber}: ${job.beatHeading}`.slice(0, 180),
            fileName: result.fileName,
            localUrl: result.localUrl,
            fileSizeBytes: result.fileSizeBytes,
            clipStartSec: job.clipStartSec,
            clipEndSec: job.clipEndSec,
            sectionKey: job.sectionKey,
            status: 'ready'
          })
        }
        sourceFilePath = path.join(CLIPS_DIR, path.basename(result.fileName))
      }

      const actualExt = path.extname(sourceFilePath) || (existing?.assetKind === 'image' ? '.jpg' : '.mp4')
      const descriptiveName = `${job.baseDescriptive}${actualExt}`
      const destPath = path.join(bundleDir, descriptiveName)
      fs.copyFileSync(sourceFilePath, destPath)

      return {
        beatNumber: job.beatNumber,
        beatHeading: job.beatHeading,
        fileName: descriptiveName,
        assetKind: existing?.assetKind || (actualExt === '.jpg' ? 'image' : 'video'),
        platform: job.platform,
        sourceUrl: job.sourceUrl,
        status: 'downloaded'
      }
    } catch (err) {
      return {
        beatNumber: job.beatNumber,
        beatHeading: job.beatHeading,
        fileName: `${job.baseDescriptive}${job.preferImage ? '.jpg' : '.mp4'}`,
        platform: job.platform,
        sourceUrl: job.sourceUrl,
        status: 'failed',
        error: err.message || 'Download failed'
      }
    }
  })

  const allClipRecords = [...downloadedResults, ...skippedCitations]

  // 4. Write manifest JSON summarizing every beat, asset, and clip filename
  const manifest = {
    title: script.title,
    subtitle: script.subtitle,
    topicMeta: script.topicMeta,
    generatedAt: new Date().toISOString(),
    folderName,
    clips: allClipRecords,
    beats: (script.beats || []).map(b => ({
      beatNumber: b.beatNumber,
      heading: b.heading,
      commentaryCue: b.commentaryCue,
      assets: b.assets
    }))
  }
  fs.writeFileSync(path.join(bundleDir, '00-ASSETS-MANIFEST.json'), JSON.stringify(manifest, null, 2), 'utf8')

  return { folderName, bundleDir, clips: allClipRecords }
}

const streamFolderAsZip = (res, bundleDir, folderName) => {
  res.setHeader('Content-Type', 'application/zip')
  res.setHeader('Content-Disposition', `attachment; filename="${folderName}.zip"`)

  const archive = archiver('zip', { zlib: { level: 6 } })
  archive.on('error', (err) => {
    if (!res.headersSent) {
      res.status(500).json({ message: err.message || 'ZIP creation failed' })
    } else {
      res.end()
    }
  })

  archive.pipe(res)
  archive.directory(bundleDir, folderName)
  return archive.finalize()
}

module.exports = { prepareScriptAssetsFolder, streamFolderAsZip }
