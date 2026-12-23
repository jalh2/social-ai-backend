const mongoose = require('mongoose')

const ALLOWED_LEVERS = [
  'trending',
  'unique_angle',
  'uniquely_you',
  'broad_topic_shown_simply',
  'easy_to_copy_format',
  'make_people_feel_seen'
]

const leverPulledSchema = new mongoose.Schema({
  lever: {
    type: String,
    enum: ALLOWED_LEVERS,
    required: true
  },
  label: { type: String, default: '' },
  evidence: { type: String, default: '' }
}, { _id: false })

const viralSceneSchema = new mongoose.Schema({
  sceneNumber: { type: Number, required: true },
  mode: {
    type: String,
    enum: ['fullscreen_cam', 'clip_reaction', 'asset_pip', 'demo_broll'],
    default: 'fullscreen_cam'
  },
  layoutVariant: {
    type: String,
    enum: ['split', 'cam_primary', 'overlay', 'blur_contain'],
    default: 'split'
  },
  spokenLines: { type: String, default: '' },
  onScreenText: { type: String, default: '' },
  visualDirection: { type: String, default: '' },
  durationEstSec: { type: Number, default: 6 },
  clipStartSec: { type: Number, default: null },
  clipEndSec: { type: Number, default: null }
}, { _id: false })

const directorCardSchema = new mongoose.Schema({
  firstFrameCheck: { type: [String], default: [] },
  cameraCharismaTips: { type: [String], default: [] },
  formatSpecificTip: { type: String, default: '' }
}, { _id: false })

const viralVariationSchema = new mongoose.Schema({
  variationIndex: { type: Number, default: 0 },
  angleTitle: { type: String, default: '' },
  iteratedDimension: { type: String, default: '' },
  polarizationHookNote: { type: String, default: '' },
  highIntentCta: { type: String, default: '' },
  scenes: { type: [viralSceneSchema], default: [] },
  directorCard: { type: directorCardSchema, default: () => ({}) }
}, { _id: false })

const sourceItemSnapshotSchema = new mongoose.Schema({
  uid: { type: String, default: '' },
  platform: { type: String, default: 'manual' },
  sourceName: { type: String, default: '' },
  authorHandle: { type: String, default: '' },
  followerCount: { type: Number, default: 0 },
  title: { type: String, default: '' },
  text: { type: String, default: '' },
  transcript: { type: String, default: '' },
  thumbnailUrl: { type: String, default: '' },
  url: { type: String, default: '' },
  mediaType: { type: String, default: 'video' },
  mediaUrl: { type: String, default: '' },
  durationSec: { type: Number, default: 0 },
  clipStartSec: { type: Number, default: null },
  clipEndSec: { type: Number, default: null },
  metrics: {
    views: { type: Number, default: 0 },
    likes: { type: Number, default: 0 },
    comments: { type: Number, default: 0 },
    reposts: { type: Number, default: 0 }
  },
  creatorAvgViews: { type: Number, default: 0 },
  outlierRatio: { type: Number, default: 0 }
}, { _id: false })

const viralScriptSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  nicheId: { type: mongoose.Schema.Types.ObjectId, ref: 'NicheProfile', index: true, default: null },
  storyId: { type: mongoose.Schema.Types.ObjectId, ref: 'StoryProject', default: null },
  sourceItem: { type: sourceItemSnapshotSchema, required: true },
  status: {
    type: String,
    enum: ['analyzed', 'generated'],
    default: 'analyzed'
  },
  leversPulled: { type: [leverPulledSchema], default: [] },
  verdict: {
    type: String,
    enum: ['skip', 'worth_testing', 'high_viral_potential'],
    default: 'worth_testing'
  },
  verdictSummary: { type: String, default: '' },
  ideaVsMessenger: {
    messengerDependent: { type: Boolean, default: false },
    note: { type: String, default: '' }
  },
  targetAudienceSnapshot: {
    identityCallouts: { type: [String], default: [] },
    corePainOrContradiction: { type: String, default: '' },
    shareabilityTrigger: { type: String, default: '' }
  },
  deconstruction: {
    concept: { type: String, default: '' },
    hookVerbal: { type: String, default: '' },
    hookVisual: { type: String, default: '' },
    retentionMechanisms: { type: [String], default: [] },
    reward: { type: String, default: '' },
    scriptStructure: { type: [String], default: [] },
    reactionClipWindow: {
      startSec: { type: Number, default: 0 },
      endSec: { type: Number, default: 20 },
      reason: { type: String, default: '' }
    }
  },
  variations: { type: [viralVariationSchema], default: [] },
  selectedVariationIndex: { type: Number, default: 0 },
  multimodalUsed: { type: Boolean, default: false },
  providerUsed: { type: String, default: '' },
  modelUsed: { type: String, default: '' }
}, { timestamps: true })

module.exports = mongoose.model('ViralScript', viralScriptSchema)
module.exports.ALLOWED_LEVERS = ALLOWED_LEVERS
