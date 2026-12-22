const mongoose = require('mongoose')
const VerifiedAccount = require('../models/verifiedAccountModel')

const REGISTRY_TTL_MS = 45 * 24 * 60 * 60 * 1000 // 45 days

const SHARED_CONTENT_DOMAINS = new Set([
  'linktr.ee',
  'beacons.ai',
  'solo.to',
  'hoo.be',
  'bio.site',
  'carrd.co',
  'stan.store',
  'substack.com',
  'medium.com',
  'patreon.com',
  'ko-fi.com',
  'buymeacoffee.com',
  'gumroad.com',
  'youtube.com',
  'youtu.be',
  'instagram.com',
  'instagr.am',
  'tiktok.com',
  'x.com',
  'twitter.com',
  'facebook.com',
  'fb.com',
  'threads.net',
  'threads.com',
  'bsky.app',
  'reddit.com',
  'discord.gg',
  'discord.com',
  'twitch.tv',
  'kick.com',
  'linkedin.com',
  'pinterest.com',
  'snapchat.com',
  'tumblr.com',
  't.me',
  'telegram.me',
  'whatsapp.com',
  'spotify.com',
  'apple.com',
  'soundcloud.com',
  'bandcamp.com',
  'amazon.com',
  'audible.com',
  'github.com',
  'Shopify.com'.toLowerCase(),
  'etsy.com',
  'wikipedia.org',
  'wikidata.org',
  'bit.ly',
  'tinyurl.com'
])

const PROVENANCE_RANK = {
  manual: 100,
  wikidata: 95,
  website: 92,
  youtube_links: 88,
  link_in_bio: 85,
  apify_crawl: 82,
  apify_search: 78,
  live_probe: 72,
  seed: 70,
  registry: 70,
  '': 0
}

const DETERMINISTIC_PROVENANCES = new Set([
  'manual',
  'wikidata',
  'website',
  'youtube_links',
  'link_in_bio',
  'apify_crawl',
  'apify_search',
  'live_probe',
  'seed',
  'registry'
])

const isDbReady = () => mongoose.connection && mongoose.connection.readyState === 1

const isDedicatedDomain = (domain = '') => {
  const clean = String(domain || '').trim().toLowerCase().replace(/^www\./, '')
  if (!clean || !clean.includes('.')) return false
  for (const shared of SHARED_CONTENT_DOMAINS) {
    if (clean === shared || clean.endsWith(`.${shared}`)) return false
  }
  return true
}

/**
 * Looks up a verified entity record by canonical name, aliases, or dedicated website domain.
 * Returns null if missing or expired past REGISTRY_TTL_MS.
 */
const lookupVerifiedAccount = async ({ name = '', aliases = [], domain = '' } = {}) => {
  if (!isDbReady()) return null

  const aliasKeys = VerifiedAccount.buildAliasKeys(name, aliases)
  const cleanDom = isDedicatedDomain(domain)
    ? String(domain).trim().toLowerCase().replace(/^www\./, '')
    : ''

  const orClauses = []
  if (aliasKeys.length > 0) {
    orClauses.push({ normalizedName: { $in: aliasKeys } })
    orClauses.push({ normalizedAliases: { $in: aliasKeys } })
  }
  if (cleanDom) {
    orClauses.push({ 'handles.domain': cleanDom })
  }
  if (orClauses.length === 0) return null

  try {
    const cutoff = new Date(Date.now() - REGISTRY_TTL_MS)
    const doc = await VerifiedAccount.findOne({
      $or: orClauses,
      lastVerifiedAt: { $gte: cutoff }
    }).lean()

    if (!doc) return null

    VerifiedAccount.updateOne({ _id: doc._id }, { $inc: { hitCount: 1 } }).catch(() => {})
    return doc
  } catch {
    return null
  }
}

/**
 * Safely merges newly verified handles & metadata into the global VerifiedAccount registry.
 * Never persists unverified LLM guesses and respects PROVENANCE_RANK so higher-trust
 * handles are never overwritten by weaker signals.
 */
const upsertVerifiedAccount = async ({
  name = '',
  aliases = [],
  wikidataId = '',
  wikipediaUrl = '',
  description = '',
  handles = {},
  handleProvenance = {},
  followerCounts = {},
  allowOverwrite = false
} = {}) => {
  if (!isDbReady()) return null

  const canonicalName = String(name || '').trim()
  const normalizedName = VerifiedAccount.normalizeEntityKey(canonicalName)
  if (!canonicalName || !normalizedName || normalizedName.length < 2) return null

  // Filter strictly to deterministically verified handles
  const incomingHandles = {}
  const incomingProv = {}
  for (const plat of ['x', 'instagram', 'tiktok', 'facebook', 'youtube', 'domain']) {
    const val = String(handles[plat] || '').trim()
    const prov = String(handleProvenance[plat] || '').trim()
    if (val && DETERMINISTIC_PROVENANCES.has(prov)) {
      incomingHandles[plat] = val
      incomingProv[plat] = prov === 'registry' ? 'website' : prov
    }
  }
  if (handles.rssUrl && /^https?:\/\//i.test(String(handles.rssUrl).trim())) {
    incomingHandles.rssUrl = String(handles.rssUrl).trim()
  }

  const hasVerifiedData = Object.keys(incomingHandles).length > 0 || Boolean(wikidataId)
  if (!hasVerifiedData) return null

  try {
    const aliasKeys = VerifiedAccount.buildAliasKeys(canonicalName, aliases)
    let existing = await VerifiedAccount.findOne({
      $or: [
        { normalizedName },
        ...(aliasKeys.length ? [{ normalizedAliases: { $in: aliasKeys } }] : [])
      ]
    })

    if (!existing && incomingHandles.domain && isDedicatedDomain(incomingHandles.domain)) {
      existing = await VerifiedAccount.findOne({ 'handles.domain': incomingHandles.domain })
    }

    if (!existing) {
      const cleanAliases = [...new Set([canonicalName, ...aliases].map(a => String(a || '').trim()).filter(Boolean))]
      return await VerifiedAccount.create({
        normalizedName,
        canonicalName,
        aliases: cleanAliases,
        normalizedAliases: aliasKeys,
        wikidataId: String(wikidataId || '').trim(),
        wikipediaUrl: String(wikipediaUrl || '').trim(),
        description: String(description || '').trim().slice(0, 300),
        handles: {
          x: incomingHandles.x || '',
          instagram: incomingHandles.instagram || '',
          tiktok: incomingHandles.tiktok || '',
          facebook: incomingHandles.facebook || '',
          youtube: incomingHandles.youtube || '',
          domain: incomingHandles.domain || '',
          rssUrl: incomingHandles.rssUrl || ''
        },
        handleProvenance: {
          x: incomingProv.x || '',
          instagram: incomingProv.instagram || '',
          tiktok: incomingProv.tiktok || '',
          facebook: incomingProv.facebook || '',
          youtube: incomingProv.youtube || '',
          domain: incomingProv.domain || ''
        },
        followerCounts: {
          x: Number(followerCounts.x) || 0,
          instagram: Number(followerCounts.instagram) || 0,
          tiktok: Number(followerCounts.tiktok) || 0,
          facebook: Number(followerCounts.facebook) || 0,
          youtube: Number(followerCounts.youtube) || 0
        },
        lastVerifiedAt: new Date()
      })
    }

    // Merge respecting trust hierarchy
    for (const plat of ['x', 'instagram', 'tiktok', 'facebook', 'youtube', 'domain']) {
      const nextVal = incomingHandles[plat]
      const nextProv = incomingProv[plat]
      if (!nextVal || !nextProv) continue

      const curVal = String(existing.handles?.[plat] || '').trim()
      const curProv = String(existing.handleProvenance?.[plat] || '').trim()
      const curRank = PROVENANCE_RANK[curProv] || 0
      const nextRank = PROVENANCE_RANK[nextProv] || 0

      if (!curVal || allowOverwrite || nextRank >= curRank) {
        existing.handles[plat] = nextVal
        existing.handleProvenance[plat] = nextProv
      }
    }

    if (incomingHandles.rssUrl && (!existing.handles.rssUrl || allowOverwrite)) {
      existing.handles.rssUrl = incomingHandles.rssUrl
    }

    for (const plat of ['x', 'instagram', 'tiktok', 'facebook', 'youtube']) {
      const count = Number(followerCounts[plat]) || 0
      if (count > 0) {
        existing.followerCounts[plat] = count
      }
    }

    if (wikidataId && !existing.wikidataId) existing.wikidataId = String(wikidataId).trim()
    if (wikipediaUrl && !existing.wikipediaUrl) existing.wikipediaUrl = String(wikipediaUrl).trim()
    if (description && !existing.description) existing.description = String(description).trim().slice(0, 300)

    const mergedAliases = new Set([...(existing.aliases || []), canonicalName, ...aliases].map(a => String(a || '').trim()).filter(Boolean))
    existing.aliases = [...mergedAliases]
    const mergedNormAliases = new Set([
      ...(existing.normalizedAliases || []),
      ...VerifiedAccount.buildAliasKeys(existing.canonicalName, existing.aliases)
    ])
    existing.normalizedAliases = [...mergedNormAliases]
    existing.lastVerifiedAt = new Date()

    await existing.save()
    return existing
  } catch {
    return null
  }
}

module.exports = {
  REGISTRY_TTL_MS,
  PROVENANCE_RANK,
  DETERMINISTIC_PROVENANCES,
  isDedicatedDomain,
  lookupVerifiedAccount,
  upsertVerifiedAccount
}
