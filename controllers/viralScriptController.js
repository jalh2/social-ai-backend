const path = require('path')
const ViralScript = require('../models/viralScriptModel')
const StoryProject = require('../models/storyProjectModel')
const NicheProfile = require('../models/nicheProfileModel')
const DownloadedClip = require('../models/downloadedClipModel')
const { ensureDefaultHipHopNiche } = require('../seeds/seedSources')
const { fetchSinglePostByUrl } = require('../services/aggregatorService')
const { resolveFfmpegBinary } = require('../adapters/mediaDownloader')
const { normalizeClipSection } = require('../utils/clipSection')
const {
  analyzeSingleContent,
  generateViralVariations,
  rewriteSingleScene
} = require('../services/viralScriptService')

const detectPlatformFromUrl = (url = '') => {
  const lower = String(url).toLowerCase()
  if (lower.includes('tiktok.com')) return 'tiktok'
  if (lower.includes('instagram.com')) return 'instagram'
  if (lower.includes('youtube.com') || lower.includes('youtu.be')) return 'youtube'
  if (lower.includes('x.com') || lower.includes('twitter.com')) return 'x'
  if (lower.includes('facebook.com') || lower.includes('fb.watch')) return 'facebook'
  return 'manual'
}

const resolveNiche = async (nicheId) => {
  if (nicheId) {
    const found = await NicheProfile.findById(nicheId).lean()
    if (found) return found
  }
  return ensureDefaultHipHopNiche()
}

const findLocalClipForAnalysis = async ({ userId, sourceUid, sourceUrl, clipStartSec, clipEndSec }) => {
  const query = { userId, status: 'ready', assetKind: 'video' }
  if (sourceUid) query.sourceUid = sourceUid
  else if (sourceUrl) query.sourceUrl = sourceUrl
  else return { localClipPath: '', alreadyTrimmed: false }

  const desiredSection = normalizeClipSection({
    startSec: clipStartSec,
    endSec: clipEndSec,
    enforceDefault: false
  })

  if (desiredSection.hasSection) {
    const exactSectionClip = await DownloadedClip.findOne({
      ...query,
      sectionKey: desiredSection.sectionKey
    }).sort({ updatedAt: -1 }).lean()

    if (exactSectionClip?.fileName) {
      return {
        localClipPath: path.join(__dirname, '..', 'uploads', 'clips', exactSectionClip.fileName),
        alreadyTrimmed: true
      }
    }
  }

  const clip = await DownloadedClip.findOne(query).sort({ updatedAt: -1 }).lean()
  if (!clip || !clip.fileName) return { localClipPath: '', alreadyTrimmed: false }

  const clipHasSection = typeof clip.clipStartSec === 'number' && typeof clip.clipEndSec === 'number'
  return {
    localClipPath: path.join(__dirname, '..', 'uploads', 'clips', clip.fileName),
    alreadyTrimmed: Boolean(!desiredSection.hasSection && clipHasSection && (clip.clipEndSec - clip.clipStartSec <= 45))
  }
}

const analyzePost = async (req, res) => {
  const {
    nicheId,
    storyId = null,
    itemUid = '',
    url = '',
    sourceItem = null,
    title = '',
    text = '',
    transcript = '',
    authorHandle = '',
    platform = '',
    clipStartSec = null,
    clipEndSec = null
  } = req.body

  let resolvedItem = sourceItem && typeof sourceItem === 'object' ? { ...sourceItem } : null
  let resolvedNicheId = nicheId || null

  // Option A: Launched from a StoryProject ContentCard
  if (!resolvedItem && storyId && itemUid) {
    const story = await StoryProject.findOne({ _id: storyId, userId: req.session.user.id }).lean()
    if (!story) return res.status(404).json({ message: 'Story not found' })
    const found = (story.items || []).find(i => i.uid === itemUid)
    if (!found) return res.status(404).json({ message: 'Content item not found in story' })
    resolvedItem = { ...found }
    if (!resolvedNicheId && story.nicheId) resolvedNicheId = story.nicheId
  }

  // Option B: Pasted single URL (try Apify single-URL enrichment first, fall back to manual metadata)
  if (!resolvedItem && url && String(url).trim()) {
    const cleanUrl = String(url).trim()
    let fetched = null
    try {
      fetched = await fetchSinglePostByUrl(cleanUrl)
    } catch {
      fetched = null
    }
    resolvedItem = fetched
      ? {
          ...fetched,
          title: title || fetched.title,
          text: text || fetched.text,
          transcript: transcript || fetched.transcript
        }
      : {
          uid: `manual:${Date.now()}`,
          platform: platform || detectPlatformFromUrl(cleanUrl),
          sourceName: authorHandle || 'Pasted Post',
          authorHandle: authorHandle || '',
          title: title || cleanUrl,
          text: text || '',
          transcript: transcript || '',
          url: cleanUrl,
          mediaType: 'video'
        }
  }

  // Option C: Direct caption/transcript text without URL
  if (!resolvedItem && (title || text || transcript)) {
    resolvedItem = {
      uid: `manual:${Date.now()}`,
      platform: platform || 'manual',
      sourceName: authorHandle || 'Manual Concept',
      authorHandle: authorHandle || '',
      title: title || String(text || transcript).slice(0, 120),
      text: text || '',
      transcript: transcript || '',
      url: '',
      mediaType: 'video'
    }
  }

  if (!resolvedItem) {
    return res.status(400).json({ message: 'Provide a story item, post URL, or caption/transcript to analyze.' })
  }

  const niche = await resolveNiche(resolvedNicheId)
  const { localClipPath, alreadyTrimmed } = await findLocalClipForAnalysis({
    userId: req.session.user.id,
    sourceUid: resolvedItem.uid,
    sourceUrl: resolvedItem.url,
    clipStartSec: clipStartSec ?? resolvedItem.clipStartSec,
    clipEndSec: clipEndSec ?? resolvedItem.clipEndSec
  })

  const analysis = await analyzeSingleContent({
    sourceItem: resolvedItem,
    niche,
    localClipPath,
    localClipAlreadyTrimmed: alreadyTrimmed,
    ffmpegBin: resolveFfmpegBinary(),
    clipStartSec: clipStartSec ?? resolvedItem.clipStartSec,
    clipEndSec: clipEndSec ?? resolvedItem.clipEndSec
  })

  const created = await ViralScript.create({
    userId: req.session.user.id,
    nicheId: niche?._id || null,
    storyId: storyId || null,
    sourceItem: analysis.sourceItem,
    status: 'analyzed',
    leversPulled: analysis.leversPulled,
    verdict: analysis.verdict,
    verdictSummary: analysis.verdictSummary,
    ideaVsMessenger: analysis.ideaVsMessenger,
    targetAudienceSnapshot: analysis.targetAudienceSnapshot,
    deconstruction: analysis.deconstruction,
    multimodalUsed: analysis.multimodalUsed,
    providerUsed: analysis.providerUsed,
    modelUsed: analysis.modelUsed
  })

  return res.status(201).json(created)
}

const generateVariations = async (req, res) => {
  const { id } = req.params
  const { targetAudienceSnapshot, creatorNotes = '', nicheId } = req.body

  const doc = await ViralScript.findOne({ _id: id, userId: req.session.user.id })
  if (!doc) return res.status(404).json({ message: 'Viral script not found' })

  if (targetAudienceSnapshot && typeof targetAudienceSnapshot === 'object') {
    doc.targetAudienceSnapshot = {
      identityCallouts: Array.isArray(targetAudienceSnapshot.identityCallouts)
        ? targetAudienceSnapshot.identityCallouts.map(s => String(s || '').trim()).filter(Boolean)
        : doc.targetAudienceSnapshot?.identityCallouts || [],
      corePainOrContradiction: typeof targetAudienceSnapshot.corePainOrContradiction === 'string'
        ? targetAudienceSnapshot.corePainOrContradiction.trim()
        : doc.targetAudienceSnapshot?.corePainOrContradiction || '',
      shareabilityTrigger: typeof targetAudienceSnapshot.shareabilityTrigger === 'string'
        ? targetAudienceSnapshot.shareabilityTrigger.trim()
        : doc.targetAudienceSnapshot?.shareabilityTrigger || ''
    }
  }

  const niche = await resolveNiche(nicheId || doc.nicheId)
  const result = await generateViralVariations({
    viralScript: doc.toObject(),
    niche,
    creatorNotes
  })

  doc.variations = result.variations
  doc.status = 'generated'
  doc.selectedVariationIndex = 0
  doc.providerUsed = result.providerUsed
  doc.modelUsed = result.modelUsed
  await doc.save()

  return res.json(doc)
}

const rewriteScene = async (req, res) => {
  const { id } = req.params
  const { variationIndex = 0, sceneNumber = 1, instruction = '' } = req.body

  const doc = await ViralScript.findOne({ _id: id, userId: req.session.user.id })
  if (!doc) return res.status(404).json({ message: 'Viral script not found' })

  const niche = await resolveNiche(doc.nicheId)
  const updatedScene = await rewriteSingleScene({
    viralScript: doc.toObject(),
    variationIndex,
    sceneNumber,
    instruction,
    niche
  })

  const vIdx = Number(variationIndex)
  const sIdx = doc.variations[vIdx].scenes.findIndex(s => s.sceneNumber === Number(sceneNumber))
  if (sIdx >= 0) {
    doc.variations[vIdx].scenes[sIdx] = updatedScene
  }
  await doc.save()

  return res.json(doc)
}

const listViralScripts = async (req, res) => {
  const filter = { userId: req.session.user.id }
  if (req.query.nicheId) filter.nicheId = req.query.nicheId
  const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 25))

  const docs = await ViralScript.find(filter)
    .sort({ updatedAt: -1 })
    .limit(limit)
    .select('sourceItem.title sourceItem.platform sourceItem.authorHandle sourceItem.thumbnailUrl sourceItem.outlierRatio status verdict leversPulled variations.angleTitle nicheId createdAt updatedAt')
    .lean()

  return res.json(docs)
}

const getViralScript = async (req, res) => {
  const doc = await ViralScript.findOne({ _id: req.params.id, userId: req.session.user.id }).lean()
  if (!doc) return res.status(404).json({ message: 'Viral script not found' })
  return res.json(doc)
}

const updateViralScript = async (req, res) => {
  const doc = await ViralScript.findOne({ _id: req.params.id, userId: req.session.user.id })
  if (!doc) return res.status(404).json({ message: 'Viral script not found' })

  const { targetAudienceSnapshot, variations, selectedVariationIndex, sourceItem } = req.body
  if (sourceItem && typeof sourceItem === 'object') {
    if (sourceItem.clipStartSec !== undefined) {
      doc.sourceItem.clipStartSec = typeof sourceItem.clipStartSec === 'number' ? sourceItem.clipStartSec : null
    }
    if (sourceItem.clipEndSec !== undefined) {
      doc.sourceItem.clipEndSec = typeof sourceItem.clipEndSec === 'number' ? sourceItem.clipEndSec : null
    }
  }
  if (targetAudienceSnapshot && typeof targetAudienceSnapshot === 'object') {
    doc.targetAudienceSnapshot = {
      identityCallouts: Array.isArray(targetAudienceSnapshot.identityCallouts)
        ? targetAudienceSnapshot.identityCallouts.map(s => String(s || '').trim()).filter(Boolean)
        : doc.targetAudienceSnapshot?.identityCallouts || [],
      corePainOrContradiction: String(targetAudienceSnapshot.corePainOrContradiction || '').trim(),
      shareabilityTrigger: String(targetAudienceSnapshot.shareabilityTrigger || '').trim()
    }
  }
  if (Array.isArray(variations)) {
    doc.variations = variations
  }
  if (typeof selectedVariationIndex === 'number' && selectedVariationIndex >= 0) {
    doc.selectedVariationIndex = selectedVariationIndex
  }

  await doc.save()
  return res.json(doc)
}

const deleteViralScript = async (req, res) => {
  const deleted = await ViralScript.findOneAndDelete({ _id: req.params.id, userId: req.session.user.id })
  if (!deleted) return res.status(404).json({ message: 'Viral script not found' })
  return res.json({ message: 'Viral script deleted', id: req.params.id })
}

module.exports = {
  analyzePost,
  generateVariations,
  rewriteScene,
  listViralScripts,
  getViralScript,
  updateViralScript,
  deleteViralScript
}
