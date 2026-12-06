const path = require('path')
const fs = require('fs')
const archiver = require('archiver')
const DownloadedClip = require('../models/downloadedClipModel')
const {
  isAllowedMediaUrl,
  detectMediaPlatform,
  downloadClip
} = require('../adapters/mediaDownloader')

const CLIPS_DIR = path.join(__dirname, '..', 'uploads', 'clips')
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
    lines.push(`## ${b.beatNumber}. ${b.heading}`)
    lines.push('')
    lines.push(b.informationBlock || '')
    lines.push('')
    lines.push('**ASSETS:**')
    ;(b.assets || []).forEach(a => {
      if (a.tag === 'SOURCE') {
        lines.push(`- Source: ${a.sourceUrl || a.content}`)
      } else {
        lines.push(`- [${a.tag}] ${a.content}`)
      }
    })
    lines.push('')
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

const prepareScriptAssetsFolder = async ({ script, userId }) => {
  const folderName = `${slugify(script.title, 44)}-assets`
  const bundleDir = path.join(BUNDLES_DIR, folderName)
  fs.mkdirSync(bundleDir, { recursive: true })

  // 1. Write script & overlay text cards into the folder
  fs.writeFileSync(path.join(bundleDir, '00-SCRIPT.md'), buildScriptMarkdown(script), 'utf8')
  fs.writeFileSync(path.join(bundleDir, '00-OVERLAY-TEXT-CARDS.txt'), buildOverlayTextCards(script), 'utf8')

  // 2. Collect unique downloadable media URLs across all beats
  const seenUrls = new Set()
  const downloadQueue = []

  ;(script.beats || []).forEach(beat => {
    ;(beat.assets || []).forEach((asset, assetIdx) => {
      const candidateUrl = (asset.sourceUrl || '').trim()
      if (!candidateUrl || !isAllowedMediaUrl(candidateUrl)) return
      if (seenUrls.has(candidateUrl)) return
      seenUrls.add(candidateUrl)

      const platform = detectMediaPlatform(candidateUrl)
      const descriptiveName = `beat-${pad2(beat.beatNumber)}-${slugify(beat.heading, 38)}-${platform}.mp4`
      downloadQueue.push({
        beatNumber: beat.beatNumber,
        beatHeading: beat.heading,
        assetIndex: assetIdx,
        sourceUid: asset.sourceUid || '',
        sourceUrl: candidateUrl,
        platform,
        descriptiveName
      })
    })
  })

  // 3. Download (or reuse already downloaded) clips into the shared script folder
  const downloadedResults = []

  for (const job of downloadQueue) {
    try {
      let existing = await DownloadedClip.findOne({ sourceUrl: job.sourceUrl, status: 'ready' })
      let sourceFilePath = existing?.fileName ? path.join(CLIPS_DIR, path.basename(existing.fileName)) : ''

      if (!sourceFilePath || !fs.existsSync(sourceFilePath)) {
        const result = await downloadClip({
          url: job.sourceUrl,
          title: `beat-${pad2(job.beatNumber)}-${job.beatHeading}`
        })
        existing = await DownloadedClip.create({
          storyId: script.storyId,
          userId,
          sourceUid: job.sourceUid,
          sourceUrl: job.sourceUrl,
          platform: job.platform,
          title: `Beat ${job.beatNumber}: ${job.beatHeading}`.slice(0, 180),
          fileName: result.fileName,
          localUrl: result.localUrl,
          fileSizeBytes: result.fileSizeBytes,
          status: 'ready'
        })
        sourceFilePath = path.join(CLIPS_DIR, path.basename(result.fileName))
      }

      const destPath = path.join(bundleDir, job.descriptiveName)
      fs.copyFileSync(sourceFilePath, destPath)

      downloadedResults.push({
        beatNumber: job.beatNumber,
        beatHeading: job.beatHeading,
        fileName: job.descriptiveName,
        platform: job.platform,
        sourceUrl: job.sourceUrl,
        status: 'downloaded'
      })
    } catch (err) {
      downloadedResults.push({
        beatNumber: job.beatNumber,
        beatHeading: job.beatHeading,
        fileName: job.descriptiveName,
        platform: job.platform,
        sourceUrl: job.sourceUrl,
        status: 'failed',
        error: err.message || 'Download failed'
      })
    }
  }

  // 4. Write manifest JSON summarizing every beat, asset, and clip filename
  const manifest = {
    title: script.title,
    subtitle: script.subtitle,
    topicMeta: script.topicMeta,
    generatedAt: new Date().toISOString(),
    folderName,
    clips: downloadedResults,
    beats: (script.beats || []).map(b => ({
      beatNumber: b.beatNumber,
      heading: b.heading,
      commentaryCue: b.commentaryCue,
      assets: b.assets
    }))
  }
  fs.writeFileSync(path.join(bundleDir, '00-ASSETS-MANIFEST.json'), JSON.stringify(manifest, null, 2), 'utf8')

  return { folderName, bundleDir, clips: downloadedResults }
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
