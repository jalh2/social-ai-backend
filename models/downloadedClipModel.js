const mongoose = require('mongoose')

const downloadedClipSchema = new mongoose.Schema({
  storyId: { type: mongoose.Schema.Types.ObjectId, ref: 'StoryProject', index: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  sourceUid: { type: String, default: '' },
  sourceUrl: { type: String, required: true, trim: true },
  normalizedUrl: { type: String, default: '', index: true },
  directMediaUrl: { type: String, default: '' },
  thumbnailUrl: { type: String, default: '' },
  mediaType: { type: String, default: '' },
  platform: { type: String, default: 'unknown' },
  assetKind: {
    type: String,
    enum: ['video', 'image'],
    default: 'video'
  },
  mimeType: { type: String, default: 'video/mp4' },
  title: { type: String, default: '' },
  fileName: { type: String, default: '' },
  localUrl: { type: String, default: '' },
  fileSizeBytes: { type: Number, default: 0 },
  clipStartSec: { type: Number, default: null },
  clipEndSec: { type: Number, default: null },
  sectionKey: { type: String, default: 'full', index: true },
  status: {
    type: String,
    enum: ['downloading', 'ready', 'failed'],
    default: 'downloading'
  },
  error: { type: String, default: '' }
}, { timestamps: true })

module.exports = mongoose.model('DownloadedClip', downloadedClipSchema)
