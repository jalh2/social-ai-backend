require('dotenv').config()
const mongoose = require('mongoose')
const connectDB = require('../config')
const User = require('../models/userModel')
const { hashPassword } = require('../utils/encryption')

const seedAdmin = async () => {
  await connectDB()

  const username = process.env.SEED_ADMIN_USERNAME || 'admin'
  const password = process.env.SEED_ADMIN_PASSWORD || 'changeme123'
  const email = process.env.SEED_ADMIN_EMAIL || 'admin@socialai.local'

  const existing = await User.findOne({ username })
  if (existing) {
    console.log(`Admin user "${username}" already exists.`)
  } else {
    await User.create({
      username,
      password: hashPassword(password),
      role: 'admin',
      email,
      isActive: true
    })
    console.log(`Seeded admin user "${username}".`)
  }

  await mongoose.disconnect()
  process.exit(0)
}

seedAdmin().catch(err => {
  console.error('Failed to seed admin:', err)
  process.exit(1)
})
