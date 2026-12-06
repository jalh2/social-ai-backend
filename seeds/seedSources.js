require('dotenv').config()
const mongoose = require('mongoose')
const connectDB = require('../config')
const TrackedSource = require('../models/trackedSourceModel')
const TOP_50_HIPHOP_SOURCES = require('./hipHopSourcesData')

const upsertDefaultSources = async () => {
  let inserted = 0
  let existing = 0

  for (const src of TOP_50_HIPHOP_SOURCES) {
    const res = await TrackedSource.updateOne(
      { slug: src.slug },
      { $setOnInsert: { ...src, isCustom: false, isActive: true } },
      { upsert: true }
    )
    if (res.upsertedCount > 0) inserted += 1
    else existing += 1
  }

  return { total: TOP_50_HIPHOP_SOURCES.length, inserted, existing }
}

if (require.main === module) {
  ;(async () => {
    await connectDB()
    const result = await upsertDefaultSources()
    console.log(`Seeded Hip-Hop sources: ${result.inserted} inserted, ${result.existing} already existed (${result.total} total).`)
    await mongoose.disconnect()
    process.exit(0)
  })().catch(err => {
    console.error('Failed to seed Hip-Hop sources:', err)
    process.exit(1)
  })
}

module.exports = { upsertDefaultSources }
