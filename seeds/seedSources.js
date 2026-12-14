require('dotenv').config()
const mongoose = require('mongoose')
const connectDB = require('../config')
const NicheProfile = require('../models/nicheProfileModel')
const TrackedSource = require('../models/trackedSourceModel')
const StoryProject = require('../models/storyProjectModel')
const Script = require('../models/scriptModel')
const TOP_50_HIPHOP_SOURCES = require('./hipHopSourcesData')

const DEFAULT_HIPHOP_NICHE = {
  name: 'Hip-Hop Culture & Commentary',
  slug: 'hip-hop',
  description: 'Hip-Hop news, podcasts, beefs, court filings, viral clips, and culture commentary.',
  keywords: ['hip hop', 'hip-hop', 'rap', 'rapper'],
  angleQueryTerms: [
    'beef', 'diss', 'feud', 'slams', 'blasts', 'calls out', 'claps back',
    'exposed', 'lawsuit', 'sued', 'arrested', 'indicted', 'backlash',
    'controversy', 'scandal', 'accuses', 'fight', 'brawl'
  ],
  strictConflictFilter: true,
  producerPersona: 'You are a sharp, disciplined Hip-Hop investigative & commentary video producer.',
  creatorContext: {
    background: 'Hip-Hop culture commentator & news analyst',
    tone: 'crisp, authoritative, conversational spoken-aloud commentary',
    personalProof: '',
    offerOrCta: '',
    targetIdentityTags: ['hip-hop fans', 'podcast listeners', 'culture followers']
  },
  isBuiltIn: true,
  isActive: true
}

const ensureDefaultHipHopNiche = async () => {
  const niche = await NicheProfile.findOneAndUpdate(
    { slug: DEFAULT_HIPHOP_NICHE.slug },
    { $setOnInsert: DEFAULT_HIPHOP_NICHE },
    { upsert: true, new: true }
  )
  return niche
}

const dropLegacySlugIndexIfPresent = async () => {
  try {
    const indexes = await TrackedSource.collection.indexes()
    const legacy = indexes.find(idx => idx.name === 'slug_1' && idx.unique)
    if (legacy) {
      await TrackedSource.collection.dropIndex('slug_1')
    }
  } catch {
    // Collection may not exist yet or index already migrated
  }
}

const upsertDefaultSources = async () => {
  const hipHopNiche = await ensureDefaultHipHopNiche()
  await dropLegacySlugIndexIfPresent()

  // Backfill any existing v1 documents that predate nicheId
  await Promise.all([
    TrackedSource.updateMany(
      { $or: [{ nicheId: { $exists: false } }, { nicheId: null }] },
      { $set: { nicheId: hipHopNiche._id } }
    ),
    StoryProject.updateMany(
      { $or: [{ nicheId: { $exists: false } }, { nicheId: null }] },
      { $set: { nicheId: hipHopNiche._id } }
    ),
    Script.updateMany(
      { $or: [{ nicheId: { $exists: false } }, { nicheId: null }] },
      { $set: { nicheId: hipHopNiche._id } }
    )
  ])

  let inserted = 0
  let existing = 0

  for (const src of TOP_50_HIPHOP_SOURCES) {
    const res = await TrackedSource.updateOne(
      { userId: null, nicheId: hipHopNiche._id, slug: src.slug },
      {
        $set: {
          name: src.name,
          category: src.category,
          weight: src.weight,
          handles: src.handles
        },
        $setOnInsert: {
          userId: null,
          nicheId: hipHopNiche._id,
          slug: src.slug,
          isCrossNiche: false,
          isCustom: false,
          isActive: true
        }
      },
      { upsert: true }
    )
    if (res.upsertedCount > 0) inserted += 1
    else existing += 1

    // Also sync corrected handles onto any existing non-custom per-user copies of this seeded slug
    await TrackedSource.updateMany(
      { userId: { $ne: null }, nicheId: hipHopNiche._id, slug: src.slug, isCustom: { $ne: true } },
      { $set: { handles: src.handles } }
    )
  }

  return {
    nicheId: hipHopNiche._id,
    total: TOP_50_HIPHOP_SOURCES.length,
    inserted,
    existing
  }
}

if (require.main === module) {
  ;(async () => {
    await connectDB()
    const result = await upsertDefaultSources()
    console.log(`Seeded Hip-Hop niche (${result.nicheId}) & sources: ${result.inserted} inserted, ${result.existing} already existed (${result.total} total).`)
    await mongoose.disconnect()
    process.exit(0)
  })().catch(err => {
    console.error('Failed to seed Hip-Hop sources:', err)
    process.exit(1)
  })
}

module.exports = { upsertDefaultSources, ensureDefaultHipHopNiche, DEFAULT_HIPHOP_NICHE }
