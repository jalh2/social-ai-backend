const mongoose = require('mongoose')

const headshotSchema = new mongoose.Schema({
  label: { type: String, required: true, trim: true, maxlength: 80 },
  expressionTag: {
    type: String,
    default: 'neutral',
    trim: true,
    maxlength: 40
  },
  fileName: { type: String, required: true, trim: true },
  localUrl: { type: String, required: true, trim: true },
  mimeType: { type: String, default: 'image/jpeg' },
  createdAt: { type: Date, default: Date.now }
})

const savedStyleSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 80 },
  sourceUrl: { type: String, default: '', trim: true },
  styleBrief: {
    layout: { type: String, default: '' },
    subjectFraming: { type: String, default: '' },
    lighting: { type: String, default: '' },
    colorPaletteHex: { type: [String], default: [] },
    backgroundStyle: { type: String, default: '' },
    typographyStyle: { type: String, default: '' },
    negativeSpaceZone: { type: String, default: '' },
    moodKeywords: { type: [String], default: [] }
  },
  createdAt: { type: Date, default: Date.now }
})

const creatorKitSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    unique: true,
    index: true
  },
  headshots: { type: [headshotSchema], default: [] },
  savedStyles: { type: [savedStyleSchema], default: [] }
}, { timestamps: true })

module.exports = mongoose.model('CreatorKit', creatorKitSchema)
