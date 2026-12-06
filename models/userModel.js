const mongoose = require('mongoose')

const userSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true, trim: true },
  password: { type: String, required: true },
  role: { type: String, enum: ['admin', 'creator'], default: 'creator', required: true },
  isActive: { type: Boolean, default: true },
  email: { type: String, default: '', trim: true }
}, { timestamps: true })

module.exports = mongoose.model('User', userSchema)
