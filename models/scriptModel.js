const mongoose = require('mongoose')

const assetItemSchema = new mongoose.Schema({
  tag: {
    type: String,
    enum: ['IMAGE', 'VIDEO', 'TEXT', 'NOTE', 'DO NOT', 'VERIFY', 'SOURCE'],
    required: true
  },
  content: { type: String, required: true, trim: true },
  sourceUid: { type: String, default: null },
  sourceUrl: { type: String, default: '' },
  clipStartSec: { type: Number, default: null },
  clipEndSec: { type: Number, default: null },
  reactionCue: { type: String, default: '' },
  reactionLayout: {
    type: String,
    enum: ['split', 'cam_primary', 'overlay', 'blur_contain'],
    default: 'split'
  }
}, { _id: false })

const scriptBeatSchema = new mongoose.Schema({
  beatNumber: { type: Number, required: true },
  heading: { type: String, required: true, trim: true },
  informationBlock: { type: String, default: '' },
  assets: { type: [assetItemSchema], default: [] },
  commentaryCue: { type: String, default: '' },
  creatorCommentary: { type: String, default: '' }
}, { _id: false })

const checklistItemSchema = new mongoose.Schema({
  text: { type: String, required: true, trim: true },
  checked: { type: Boolean, default: false }
}, { _id: false })

const scriptSchema = new mongoose.Schema({
  storyId: { type: mongoose.Schema.Types.ObjectId, ref: 'StoryProject', required: true, index: true },
  nicheId: { type: mongoose.Schema.Types.ObjectId, ref: 'NicheProfile', index: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  title: { type: String, required: true, trim: true },
  subtitle: { type: String, default: '', trim: true },
  topicMeta: { type: String, default: '', trim: true },
  howToUse: { type: String, default: '', trim: true },
  hardRules: { type: String, default: '', trim: true },
  format: {
    type: String,
    enum: ['long_form', 'shorts'],
    default: 'long_form'
  },
  contentFormat: {
    type: String,
    enum: ['short_form', 'long_form'],
    default: 'long_form'
  },
  tone: { type: String, default: 'editorial_commentary' },
  creatorAngle: { type: String, default: '' },
  providerUsed: { type: String, default: '' },
  modelUsed: { type: String, default: '' },
  sourceUidsUsed: { type: [String], default: [] },
  beats: { type: [scriptBeatSchema], default: [] },
  prePublishChecklist: { type: [checklistItemSchema], default: [] },
  version: { type: Number, default: 1 }
}, { timestamps: true })

module.exports = mongoose.model('Script', scriptSchema)
