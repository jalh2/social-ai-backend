const mongoose = require('mongoose')
const { DEFAULT_PLAN_ID } = require('../config/plans')

const subscriptionSchema = new mongoose.Schema({
  planId: {
    type: String,
    enum: ['free', 'creator', 'pro'],
    default: DEFAULT_PLAN_ID
  },
  status: {
    type: String,
    enum: ['active', 'trialing', 'past_due', 'canceled'],
    default: 'active'
  },
  billingProvider: {
    type: String,
    enum: ['none', 'stripe'],
    default: 'none'
  },
  externalCustomerId: { type: String, default: '', trim: true },
  externalSubscriptionId: { type: String, default: '', trim: true },
  currentPeriodStart: { type: Date, default: null },
  currentPeriodEnd: { type: Date, default: null },
  cancelAtPeriodEnd: { type: Boolean, default: false }
}, { _id: false })

const userSchema = new mongoose.Schema({
  name: { type: String, default: '', trim: true },
  username: { type: String, required: true, unique: true, trim: true },
  email: { type: String, lowercase: true, trim: true, unique: true, sparse: true },
  password: {
    type: String,
    required: function () {
      return this.authProvider === 'local'
    }
  },
  authProvider: {
    type: String,
    enum: ['local', 'google'],
    default: 'local'
  },
  googleId: { type: String, unique: true, sparse: true },
  avatarUrl: { type: String, default: '', trim: true },
  emailVerified: { type: Boolean, default: false },
  role: { type: String, enum: ['admin', 'creator'], default: 'creator', required: true },
  isActive: { type: Boolean, default: true },
  subscription: {
    type: subscriptionSchema,
    default: () => ({ planId: DEFAULT_PLAN_ID, status: 'active', billingProvider: 'none' })
  }
}, { timestamps: true })

module.exports = mongoose.model('User', userSchema)
