const mongoose = require('mongoose')

const collectedItemSchema = new mongoose.Schema({
  uid: { type: String, required: true },
  platform: {
    type: String,
    enum: ['news', 'youtube', 'x', 'instagram', 'tiktok', 'facebook', 'manual'],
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
  matchedFrom: {
    type: String,
    enum: ['curated', 'custom_handle', 'topic_search', 'manual'],
    default: 'curated'
  },
  sourceWeight: { type: Number, default: 1 },
  relevanceScore: { type: Number, default: 0 },
  selectedForScript: { type: Boolean, default: false },
  excluded: { type: Boolean, default: false },
  isManual: { type: Boolean, default: false }
}, { _id: false })

const adapterStatusSchema = new mongoose.Schema({
  platform: { type: String, required: true },
  ok: { type: Boolean, default: true },
  count: { type: Number, default: 0 },
  durationMs: { type: Number, default: 0 },
  error: { type: String, default: '' },
  note: { type: String, default: '' }
}, { _id: false })

const storyProjectSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  nicheId: { type: mongoose.Schema.Types.ObjectId, ref: 'NicheProfile', index: true },
  topicPrompt: { type: String, required: true, trim: true },
  customHandles: { type: [String], default: [] },
  platforms: { type: [String], default: ['news', 'youtube', 'x', 'instagram', 'tiktok', 'facebook'] },
  timeWindowHours: { type: Number, default: 168 },
  items: { type: [collectedItemSchema], default: [] },
  adapterStatus: { type: [adapterStatusSchema], default: [] },
  cacheKey: { type: String, index: true },
  cacheExpiresAt: { type: Date }
}, { timestamps: true })

module.exports = mongoose.model('StoryProject', storyProjectSchema)
