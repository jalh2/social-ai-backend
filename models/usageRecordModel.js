const mongoose = require('mongoose')

const usageMetricsSchema = new mongoose.Schema({
  apifyCrawls: { type: Number, default: 0, min: 0 },
  scriptGenerations: { type: Number, default: 0, min: 0 },
  viralAnalyses: { type: Number, default: 0, min: 0 },
  thumbnailGenerations: { type: Number, default: 0, min: 0 },
  clipDownloads: { type: Number, default: 0, min: 0 }
}, { _id: false })

const usageRecordSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  periodKey: {
    type: String,
    required: true, // Format: YYYY-MM (UTC billing cycle window)
    trim: true
  },
  metrics: {
    type: usageMetricsSchema,
    default: () => ({})
  },
  lastRecordedAt: { type: Date, default: null }
}, { timestamps: true })

usageRecordSchema.index({ userId: 1, periodKey: 1 }, { unique: true })

module.exports = mongoose.model('UsageRecord', usageRecordSchema)
