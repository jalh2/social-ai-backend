const mongoose = require('mongoose')

const trackedSourceSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
  category: {
    type: String,
    enum: ['publications', 'podcasts', 'culture', 'charts', 'custom'],
    default: 'custom',
    required: true
  },
  handles: {
    x: { type: String, default: '', trim: true },
    instagram: { type: String, default: '', trim: true },
    facebook: { type: String, default: '', trim: true },
    youtube: { type: String, default: '', trim: true },
    domain: { type: String, default: '', trim: true },
    rssUrl: { type: String, default: '', trim: true }
  },
  weight: { type: Number, default: 1 },
  isCustom: { type: Boolean, default: false },
  isActive: { type: Boolean, default: true }
}, { timestamps: true })

module.exports = mongoose.model('TrackedSource', trackedSourceSchema)
