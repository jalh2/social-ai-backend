const mongoose = require('mongoose')

const normalizeEntityKey = (value = '') =>
  String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

const buildAliasKeys = (name = '', extraAliases = []) => {
  const keys = new Set()
  const rawList = [name, ...(Array.isArray(extraAliases) ? extraAliases : [])]

  // Also extract parenthetical acronym/alias if present, e.g. "HotNewHipHop (HNHH)" -> "HNHH"
  const parenMatches = String(name || '').match(/\(([^)]{2,32})\)/g) || []
  for (const m of parenMatches) {
    const inner = m.slice(1, -1).trim()
    if (inner && !/^(podcast|magazine|website|youtuber|show|tv|official)$/i.test(inner)) {
      rawList.push(inner)
    }
  }

  for (const item of rawList) {
    const norm = normalizeEntityKey(item)
    if (!norm || norm.length < 2) continue
    keys.add(norm)
    const withoutThe = norm.replace(/^the\s+/, '').trim()
    if (withoutThe && withoutThe.length >= 2) {
      keys.add(withoutThe)
    }
    const compact = withoutThe.replace(/\s+/g, '')
    if (compact && compact.length >= 3) {
      keys.add(compact)
    }
  }

  return [...keys]
}

const verifiedAccountSchema = new mongoose.Schema({
  normalizedName: { type: String, required: true, unique: true, index: true, trim: true },
  canonicalName: { type: String, required: true, trim: true },
  aliases: { type: [String], default: [] },
  normalizedAliases: { type: [String], default: [], index: true },
  wikidataId: { type: String, default: '', trim: true },
  wikipediaUrl: { type: String, default: '', trim: true },
  description: { type: String, default: '', trim: true },
  handles: {
    x: { type: String, default: '', trim: true },
    instagram: { type: String, default: '', trim: true },
    tiktok: { type: String, default: '', trim: true },
    facebook: { type: String, default: '', trim: true },
    youtube: { type: String, default: '', trim: true },
    domain: { type: String, default: '', trim: true },
    rssUrl: { type: String, default: '', trim: true }
  },
  handleProvenance: {
    x: { type: String, default: '', trim: true },
    instagram: { type: String, default: '', trim: true },
    tiktok: { type: String, default: '', trim: true },
    facebook: { type: String, default: '', trim: true },
    youtube: { type: String, default: '', trim: true },
    domain: { type: String, default: '', trim: true }
  },
  followerCounts: {
    x: { type: Number, default: 0 },
    instagram: { type: Number, default: 0 },
    tiktok: { type: Number, default: 0 },
    facebook: { type: Number, default: 0 },
    youtube: { type: Number, default: 0 }
  },
  hitCount: { type: Number, default: 0 },
  lastVerifiedAt: { type: Date, default: Date.now, index: true }
}, { timestamps: true })

const VerifiedAccount = mongoose.model('VerifiedAccount', verifiedAccountSchema)
VerifiedAccount.normalizeEntityKey = normalizeEntityKey
VerifiedAccount.buildAliasKeys = buildAliasKeys

module.exports = VerifiedAccount
