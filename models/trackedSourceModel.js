const mongoose = require('mongoose')

const trackedSourceSchema = new mongoose.Schema({
  nicheId: { type: mongoose.Schema.Types.ObjectId, ref: 'NicheProfile', index: true },
  name: { type: String, required: true, trim: true },
  slug: { type: String, required: true, lowercase: true, trim: true },
  category: {
    type: String,
    enum: ['publications', 'podcasts', 'culture', 'charts', 'cross_niche', 'custom'],
    default: 'custom',
    required: true
  },
  handles: {
    x: { type: String, default: '', trim: true },
    instagram: { type: String, default: '', trim: true },
    tiktok: { type: String, default: '', trim: true },
    facebook: { type: String, default: '', trim: true },
    youtube: { type: String, default: '', trim: true },
    domain: { type: String, default: '', trim: true },
    rssUrl: { type: String, default: '', trim: true }
  },
  baselineMetrics: {
    followerCount: { type: Number, default: 0 },
    avgViews: { type: Number, default: 0 },
    monthlyPostingFrequency: { type: Number, default: 0 },
    lastScrapedAt: { type: Date, default: null }
  },
  weight: { type: Number, default: 1 },
  isCrossNiche: { type: Boolean, default: false },
  isCustom: { type: Boolean, default: false },
  isActive: { type: Boolean, default: true }
}, { timestamps: true })

trackedSourceSchema.index({ nicheId: 1, slug: 1 }, { unique: true })

module.exports = mongoose.model('TrackedSource', trackedSourceSchema)
