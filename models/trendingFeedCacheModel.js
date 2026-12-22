const mongoose = require('mongoose')

const cachedTrendingItemSchema = new mongoose.Schema({
  id: { type: String, required: true },
  title: { type: String, default: '' },
  suggestedTopic: { type: String, default: '' },
  snippet: { type: String, default: '' },
  sourceId: { type: String, default: '' },
  sourceName: { type: String, default: '' },
  authorHandle: { type: String, default: '' },
  category: { type: String, default: 'culture' },
  platform: {
    type: String,
    enum: ['news', 'youtube', 'x', 'instagram', 'tiktok', 'facebook'],
    default: 'news'
  },
  sourceType: {
    type: String,
    enum: ['news', 'social'],
    default: 'social'
  },
  url: { type: String, default: '' },
  thumbnailUrl: { type: String, default: '' },
  publishedAt: { type: Date, default: Date.now },
  mediaType: {
    type: String,
    enum: ['video', 'image', 'carousel', 'article'],
    default: 'article'
  },
  metrics: {
    views: { type: Number, default: 0 },
    likes: { type: Number, default: 0 },
    comments: { type: Number, default: 0 },
    reposts: { type: Number, default: 0 }
  },
  outlierRatio: { type: Number, default: 0 }
}, { _id: false })

const platformRunStatusSchema = new mongoose.Schema({
  platform: { type: String, required: true },
  ok: { type: Boolean, default: false },
  count: { type: Number, default: 0 },
  error: { type: String, default: '' },
  note: { type: String, default: '' }
}, { _id: false })

const trendingFeedCacheSchema = new mongoose.Schema({
  nicheId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'NicheProfile',
    required: true,
    index: true
  },
  bucket: {
    type: String,
    enum: ['day', 'week', 'extended'],
    default: 'week'
  },
  items: { type: [cachedTrendingItemSchema], default: [] },
  platforms: { type: [platformRunStatusSchema], default: [] },
  sourcesChecked: { type: Number, default: 0 },
  fetchedAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true }
}, { timestamps: true })

trendingFeedCacheSchema.index({ nicheId: 1, bucket: 1 }, { unique: true })
trendingFeedCacheSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })

module.exports = mongoose.model('TrendingFeedCache', trendingFeedCacheSchema)
