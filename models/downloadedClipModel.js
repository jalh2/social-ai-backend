const mongoose = require('mongoose')

const downloadedClipSchema = new mongoose.Schema({
  storyId: { type: mongoose.Schema.Types.ObjectId, ref: 'StoryProject', index: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  sourceUid: { type: String, default: '' },
  sourceUrl: { type: String, required: true, trim: true },
  platform: { type: String, default: 'unknown' },
  title: { type: String, default: '' },
  fileName: { type: String, default: '' },
  localUrl: { type: String, default: '' },
  fileSizeBytes: { type: Number, default: 0 },
  status: {
    type: String,
    enum: ['downloading', 'ready', 'failed'],
    default: 'downloading'
  },
  error: { type: String, default: '' }
}, { timestamps: true })

module.exports = mongoose.model('DownloadedClip', downloadedClipSchema)
