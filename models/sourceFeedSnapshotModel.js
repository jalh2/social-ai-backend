const mongoose = require('mongoose')

const feedItemSchema = new mongoose.Schema({
  uid: { type: String, required: true },
  platform: {
    type: String,
    enum: ['instagram', 'tiktok', 'x', 'youtube', 'facebook'],
    required: true
  },
  sourceName: { type: String, default: '' },
  authorHandle: { type: String, default: '' },
  title: { type: String, default: '' },
  text: { type: String, default: '' },
  thumbnailUrl: { type: String, default: '' },
  url: { type: String, default: '' },
  publishedAt: { type: Date, default: Date.now },
  metrics: {
    views: { type: Number, default: 0 },
    likes: { type: Number, default: 0 },
    comments: { type: Number, default: 0 },
    reposts: { type: Number, default: 0 }
  },
  mediaType: {
    type: String,
    enum: ['video', 'image', 'carousel', 'article'],
    default: 'article'
  },
  mediaUrl: { type: String, default: '' },
  durationSec: { type: Number, default: 0 },
  transcript: { type: String, default: '' },
  creatorAvgViews: { type: Number, default: 0 },
  outlierRatio: { type: Number, default: 0 },
  score: { type: Number, default: 0 }
}, { _id: false })

const winningPatternSchema = new mongoose.Schema({
  pattern: { type: String, default: '' },
  evidence: { type: String, default: '' },
  howToReplicate: { type: String, default: '' }
}, { _id: false })

const sourceFeedSnapshotSchema = new mongoose.Schema({
  sourceId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'TrackedSource',
    required: true,
    index: true
  },
  nicheId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'NicheProfile',
    default: null
  },
  platform: {
    type: String,
    enum: ['instagram', 'tiktok', 'x', 'youtube', 'facebook'],
    required: true
  },
  handle: { type: String, default: '' },
  avgViews: { type: Number, default: 0 },
  avgEngagement: { type: Number, default: 0 },
  items: { type: [feedItemSchema], default: [] },
  fetchedAt: { type: Date, default: Date.now },
  performanceAnalysis: {
    analyzedAt: { type: Date, default: null },
    provider: { type: String, default: '' },
    model: { type: String, default: '' },
    executiveSummary: { type: String, default: '' },
    whyViralSucceeded: { type: [String], default: [] },
    whyFlopsUnderperformed: { type: [String], default: [] },
    winningPatterns: { type: [winningPatternSchema], default: [] },
    avoidList: { type: [String], default: [] },
    nextVideoIdeas: { type: [String], default: [] }
  }
}, { timestamps: true })

sourceFeedSnapshotSchema.index({ sourceId: 1, platform: 1 }, { unique: true })

module.exports = mongoose.model('SourceFeedSnapshot', sourceFeedSnapshotSchema)
