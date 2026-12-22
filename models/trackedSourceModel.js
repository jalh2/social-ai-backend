const mongoose = require('mongoose')

const trackedSourceSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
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
  handleStatus: {
    x: { type: String, enum: ['verified', 'unverified', 'invalid'], default: 'unverified' },
    instagram: { type: String, enum: ['verified', 'unverified', 'invalid'], default: 'unverified' },
    tiktok: { type: String, enum: ['verified', 'unverified', 'invalid'], default: 'unverified' },
    facebook: { type: String, enum: ['verified', 'unverified', 'invalid'], default: 'unverified' },
    youtube: { type: String, enum: ['verified', 'unverified', 'invalid'], default: 'unverified' },
    lastVerifiedAt: { type: Date, default: null }
  },
  handleProvenance: {
    x: { type: String, default: '', trim: true },
    instagram: { type: String, default: '', trim: true },
    tiktok: { type: String, default: '', trim: true },
    facebook: { type: String, default: '', trim: true },
    youtube: { type: String, default: '', trim: true },
    domain: { type: String, default: '', trim: true }
  },
  wikidataId: { type: String, default: '', trim: true },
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

trackedSourceSchema.index({ userId: 1, nicheId: 1, slug: 1 }, { unique: true })

const TrackedSource = mongoose.model('TrackedSource', trackedSourceSchema)

let indexMigrated = false
const ensurePerUserSourceIndex = async () => {
  if (indexMigrated) return
  indexMigrated = true
  try {
    const indexes = await TrackedSource.collection.indexes()
    if (indexes.some(idx => idx.name === 'nicheId_1_slug_1')) {
      await TrackedSource.collection.dropIndex('nicheId_1_slug_1')
    }
    await TrackedSource.collection.createIndex({ userId: 1, nicheId: 1, slug: 1 }, { unique: true })
  } catch {
    // Non-blocking: index may already be migrated or collection not yet created
  }
}

TrackedSource.ensurePerUserSourceIndex = ensurePerUserSourceIndex

module.exports = TrackedSource
