const StoryProject = require('../models/storyProjectModel')
const Script = require('../models/scriptModel')
const NicheProfile = require('../models/nicheProfileModel')
const { generateScriptFromSelected, regenerateSingleBeat } = require('../services/scriptWriterService')
const { prepareScriptAssetsFolder, streamFolderAsZip } = require('../services/assetBundleService')

const buildSourceMap = (story) => {
  const map = {}
  if (!story || !Array.isArray(story.items)) return map
  story.items.forEach(item => {
    map[item.uid] = item
  })
  return map
}

const generateScript = async (req, res) => {
  const {
    storyId,
    format = 'long_form',
    contentFormat = '',
    tone = 'editorial_commentary',
    creatorAngle = ''
  } = req.body

  const resolvedContentFormat = contentFormat === 'short_form' || format === 'shorts'
    ? 'short_form'
    : 'long_form'
  const resolvedFormat = resolvedContentFormat === 'short_form' ? 'shorts' : 'long_form'

  if (!storyId) {
    return res.status(400).json({ message: 'storyId is required.' })
  }

  const story = await StoryProject.findById(storyId).lean()
  if (!story) {
    return res.status(404).json({ message: 'Story not found.' })
  }

  const selectedItems = (story.items || []).filter(i => i.selectedForScript && !i.excluded)
  if (selectedItems.length === 0) {
    return res.status(400).json({ message: 'Select at least 1 card for your script before generating.' })
  }

  const niche = story.nicheId ? await NicheProfile.findById(story.nicheId).lean() : null

  const generated = await generateScriptFromSelected({
    topicPrompt: story.topicPrompt,
    selectedItems,
    format: resolvedFormat,
    contentFormat: resolvedContentFormat,
    tone,
    creatorAngle,
    niche
  })

  const script = await Script.create({
    storyId: story._id,
    nicheId: story.nicheId || undefined,
    userId: req.session.user.id,
    title: generated.title,
    subtitle: generated.subtitle,
    topicMeta: generated.topicMeta,
    howToUse: generated.howToUse,
    hardRules: generated.hardRules,
    format: resolvedFormat,
    contentFormat: resolvedContentFormat,
    tone,
    creatorAngle: String(creatorAngle || '').trim(),
    providerUsed: generated.providerUsed,
    modelUsed: generated.modelUsed,
    sourceUidsUsed: generated.sourceUidsUsed,
    beats: generated.beats,
    prePublishChecklist: generated.prePublishChecklist,
    version: 1
  })

  return res.status(201).json({
    ...script.toObject(),
    sourceMap: buildSourceMap(story)
  })
}

const listScripts = async (req, res) => {
  const filter = {}
  if (req.session?.user?.role !== 'admin' && req.session?.user?.id) {
    filter.userId = req.session.user.id
  }
  if (req.query.storyId) {
    filter.storyId = req.query.storyId
  }
  if (req.query.nicheId && String(req.query.nicheId).trim()) {
    filter.nicheId = String(req.query.nicheId).trim()
  }

  const scripts = await Script.find(filter)
    .select('storyId nicheId title subtitle format contentFormat tone providerUsed modelUsed version beats createdAt updatedAt')
    .sort({ updatedAt: -1, createdAt: -1 })
    .limit(40)
    .lean()

  return res.json(
    scripts.map(s => ({
      _id: s._id,
      storyId: s.storyId,
      nicheId: s.nicheId || null,
      title: s.title,
      subtitle: s.subtitle || '',
      format: s.format,
      contentFormat: s.contentFormat || (s.format === 'shorts' ? 'short_form' : 'long_form'),
      tone: s.tone,
      providerUsed: s.providerUsed,
      modelUsed: s.modelUsed,
      version: s.version,
      beatCount: (s.beats || []).length,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt
    }))
  )
}

const getScript = async (req, res) => {
  const script = await Script.findById(req.params.id).lean()
  if (!script) return res.status(404).json({ message: 'Script not found.' })

  const story = await StoryProject.findById(script.storyId).lean()
  return res.json({
    ...script,
    topicPrompt: story?.topicPrompt || '',
    sourceMap: buildSourceMap(story)
  })
}

const updateScript = async (req, res) => {
  const script = await Script.findById(req.params.id)
  if (!script) return res.status(404).json({ message: 'Script not found.' })

  if (typeof req.body.title === 'string' && req.body.title.trim()) {
    script.title = req.body.title.trim()
  }
  if (typeof req.body.subtitle === 'string') script.subtitle = req.body.subtitle.trim()
  if (typeof req.body.topicMeta === 'string') script.topicMeta = req.body.topicMeta.trim()
  if (typeof req.body.howToUse === 'string') script.howToUse = req.body.howToUse.trim()
  if (typeof req.body.hardRules === 'string') script.hardRules = req.body.hardRules.trim()

  if (Array.isArray(req.body.beats)) {
    script.beats = req.body.beats.map((b, idx) => ({
      beatNumber: idx + 1,
      heading: String(b.heading || `Beat ${idx + 1}`).trim(),
      informationBlock: String(b.informationBlock || '').trim(),
      assets: Array.isArray(b.assets)
        ? b.assets.map(a => ({
            tag: a.tag || 'NOTE',
            content: String(a.content || '').trim(),
            sourceUid: a.sourceUid || null,
            sourceUrl: String(a.sourceUrl || '').trim(),
            clipStartSec: typeof a.clipStartSec === 'number' && Number.isFinite(a.clipStartSec) ? a.clipStartSec : null,
            clipEndSec: typeof a.clipEndSec === 'number' && Number.isFinite(a.clipEndSec) ? a.clipEndSec : null,
            reactionCue: String(a.reactionCue || '').trim(),
            reactionLayout: ['split', 'cam_primary', 'overlay', 'blur_contain'].includes(a.reactionLayout)
              ? a.reactionLayout
              : 'split'
          }))
        : [],
      commentaryCue: String(b.commentaryCue || '').trim(),
      creatorCommentary: String(b.creatorCommentary || '').trim()
    }))
    script.sourceUidsUsed = [
      ...new Set(script.beats.flatMap(b => (b.assets || []).map(a => a.sourceUid).filter(Boolean)))
    ]
    script.version = (script.version || 1) + 1
  }

  if (Array.isArray(req.body.prePublishChecklist)) {
    script.prePublishChecklist = req.body.prePublishChecklist.map(item => ({
      text: String(item.text || '').trim(),
      checked: Boolean(item.checked)
    })).filter(c => c.text)
  }

  await script.save()
  const story = await StoryProject.findById(script.storyId).lean()
  return res.json({
    ...script.toObject(),
    topicPrompt: story?.topicPrompt || '',
    sourceMap: buildSourceMap(story)
  })
}

const regenerateBeat = async (req, res) => {
  const { id, beatNumber } = req.params
  const { instruction = '' } = req.body

  const script = await Script.findById(id)
  if (!script) return res.status(404).json({ message: 'Script not found.' })

  const story = await StoryProject.findById(script.storyId).lean()
  const niche = (script.nicheId || story?.nicheId)
    ? await NicheProfile.findById(script.nicheId || story.nicheId).lean()
    : null
  const selectedItems = (story?.items || []).filter(i => i.selectedForScript && !i.excluded)

  const updatedBeat = await regenerateSingleBeat({
    script: script.toObject(),
    beatNumber: Number(beatNumber),
    instruction,
    selectedItems,
    niche
  })

  const idx = script.beats.findIndex(b => b.beatNumber === Number(beatNumber))
  if (idx === -1) return res.status(404).json({ message: 'Beat not found.' })

  script.beats[idx] = updatedBeat
  script.version = (script.version || 1) + 1
  await script.save()

  return res.json({
    beat: updatedBeat,
    version: script.version
  })
}

const downloadAllAssets = async (req, res) => {
  const script = await Script.findById(req.params.id).lean()
  if (!script) return res.status(404).json({ message: 'Script not found.' })

  const { folderName, bundleDir } = await prepareScriptAssetsFolder({
    script,
    userId: req.session.user.id
  })

  return streamFolderAsZip(res, bundleDir, folderName)
}

const deleteScript = async (req, res) => {
  const deleted = await Script.findByIdAndDelete(req.params.id)
  if (!deleted) return res.status(404).json({ message: 'Script not found.' })
  return res.json({ deleted: true, id: req.params.id })
}

module.exports = {
  generateScript,
  listScripts,
  getScript,
  updateScript,
  regenerateBeat,
  downloadAllAssets,
  deleteScript
}
