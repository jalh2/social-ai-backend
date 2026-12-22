const mongoose = require('mongoose')

const cachedSourceSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  category: {
    type: String,
    enum: ['publications', 'podcasts', 'culture', 'charts', 'cross_niche'],
    default: 'culture'
  },
  handles: {
    x: { type: String, default: '' },
    instagram: { type: String, default: '' },
    tiktok: { type: String, default: '' },
    facebook: { type: String, default: '' },
    youtube: { type: String, default: '' },
    domain: { type: String, default: '' },
    rssUrl: { type: String, default: '' }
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
    x: { type: String, default: '' },
    instagram: { type: String, default: '' },
    tiktok: { type: String, default: '' },
    facebook: { type: String, default: '' },
    youtube: { type: String, default: '' },
    domain: { type: String, default: '' }
  },
  wikidataId: { type: String, default: '' },
  weight: { type: Number, default: 1.1 },
  isCrossNiche: { type: Boolean, default: false }
}, { _id: false })

const nicheDiscoveryCacheSchema = new mongoose.Schema({
  normalizedKey: { type: String, required: true, unique: true, index: true, trim: true },
  canonicalName: { type: String, required: true, trim: true },
  keywords: { type: [String], default: [] },
  angleQueryTerms: { type: [String], default: [] },
  producerPersona: { type: String, default: '' },
  suggestedIdentityTags: { type: [String], default: [] },
  sources: { type: [cachedSourceSchema], default: [] },
  verifiedVersion: { type: Number, default: 3 },
  provider: { type: String, default: '' },
  model: { type: String, default: '' },
  hitCount: { type: Number, default: 0 },
  lastUsedAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, default: null }
}, { timestamps: true })

module.exports = mongoose.model('NicheDiscoveryCache', nicheDiscoveryCacheSchema)
