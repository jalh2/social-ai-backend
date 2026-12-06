const crypto = require('crypto')

const ITERATIONS = 100000
const KEYLEN = 64
const DIGEST = 'sha512'

const hashPassword = password => {
  const salt = crypto.randomBytes(16).toString('hex')
  const hash = crypto.pbkdf2Sync(String(password), salt, ITERATIONS, KEYLEN, DIGEST).toString('hex')
  return `${salt}:${hash}`
}

const comparePassword = (password, storedPassword) => {
  if (!password || !storedPassword || !storedPassword.includes(':')) return false
  const [salt, originalHash] = storedPassword.split(':')
  const hash = crypto.pbkdf2Sync(String(password), salt, ITERATIONS, KEYLEN, DIGEST).toString('hex')
  const a = Buffer.from(hash, 'hex')
  const b = Buffer.from(originalHash, 'hex')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

module.exports = { hashPassword, comparePassword }
