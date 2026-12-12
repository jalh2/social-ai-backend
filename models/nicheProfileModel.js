const mongoose = require('mongoose')

const nicheProfileSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  name: { type: String, required: true, trim: true },
  slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
  description: { type: String, default: '', trim: true },
  keywords: { type: [String], default: [] },
  angleQueryTerms: { type: [String], default: [] },
  strictConflictFilter: { type: Boolean, default: false },
  producerPersona: { type: String, default: '', trim: true },
  creatorContext: {
    background: { type: String, default: '', trim: true },
    tone: { type: String, default: 'conversational, sharp, authentic', trim: true },
    personalProof: { type: String, default: '', trim: true },
    offerOrCta: { type: String, default: '', trim: true },
    targetIdentityTags: { type: [String], default: [] }
  },
  isBuiltIn: { type: Boolean, default: false },
  isActive: { type: Boolean, default: true }
}, { timestamps: true })

module.exports = mongoose.model('NicheProfile', nicheProfileSchema)
