const mongoose = require('mongoose')

const usageEventSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
    index: true
  },
  category: {
    type: String,
    enum: ['llm', 'vision', 'image_gen', 'apify'],
    required: true,
    index: true
  },
  feature: {
    type: String,
    required: true,
    index: true
  },
  provider: {
    type: String,
    enum: ['gemini', 'openai', 'huggingface', 'apify'],
    required: true,
    index: true
  },
  model: {
    type: String,
    default: ''
  },
  apifyRunId: {
    type: String,
    index: true,
    sparse: true
  },
  runStatus: {
    type: String,
    default: ''
  },
  inputTokens: {
    type: Number,
    default: 0
  },
  outputTokens: {
    type: Number,
    default: 0
  },
  imageCount: {
    type: Number,
    default: 0
  },
  itemCount: {
    type: Number,
    default: 0
  },
  estimatedCostUsd: {
    type: Number,
    default: 0
  },
  actualCostUsd: {
    type: Number,
    default: null
  },
  isEstimate: {
    type: Boolean,
    default: false
  },
  meta: {
    type: mongoose.Schema.Types.Mixed,
    default: {}
  }
}, { timestamps: true })

usageEventSchema.index({ createdAt: -1 })

module.exports = mongoose.model('UsageEvent', usageEventSchema)
