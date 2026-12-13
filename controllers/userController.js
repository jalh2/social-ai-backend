const crypto = require('crypto')
const User = require('../models/userModel')
const { hashPassword, comparePassword } = require('../utils/encryption')
const { signAuthToken } = require('../utils/authToken')
const { PLANS } = require('../config/plans')
const { getUserEntitlements } = require('../middleware/usageGuard')

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const toSessionUser = (user) => ({
  id: user._id.toString(),
  name: user.name || user.username,
  username: user.username,
  role: user.role,
  email: user.email || '',
  authProvider: user.authProvider || 'local',
  avatarUrl: user.avatarUrl || '',
  emailVerified: Boolean(user.emailVerified),
  planId: user.subscription?.planId || 'free',
  subscription: user.subscription || { planId: 'free', status: 'active', billingProvider: 'none' },
  createdAt: user.createdAt
})

const generateUniqueUsername = async (seed) => {
  const cleaned = String(seed || 'creator')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '')
    .slice(0, 20) || 'creator'

  let candidate = cleaned
  let attempt = 0
  while (attempt < 10) {
    const exists = await User.exists({ username: candidate })
    if (!exists) return candidate
    const suffix = crypto.randomBytes(2).toString('hex')
    candidate = `${cleaned.slice(0, 15)}_${suffix}`
    attempt += 1
  }
  return `creator_${crypto.randomBytes(4).toString('hex')}`
}

const authConfig = (req, res) => {
  const googleClientId = (process.env.GOOGLE_CLIENT_ID || '').trim()
  return res.json({
    googleEnabled: Boolean(googleClientId),
    googleClientId
  })
}

const register = async (req, res) => {
  const { name = '', email = '', password = '' } = req.body
  const normalizedEmail = String(email).trim().toLowerCase()
  const trimmedName = String(name).trim()

  if (!normalizedEmail || !EMAIL_REGEX.test(normalizedEmail)) {
    return res.status(400).json({ message: 'Please enter a valid email address' })
  }
  if (!password || String(password).length < 8) {
    return res.status(400).json({ message: 'Password must be at least 8 characters long' })
  }

  const existingEmail = await User.findOne({ email: normalizedEmail })
  if (existingEmail) {
    return res.status(409).json({ message: 'An account with this email already exists' })
  }

  const usernameSeed = trimmedName || normalizedEmail.split('@')[0]
  const username = await generateUniqueUsername(usernameSeed)

  const user = await User.create({
    name: trimmedName || username,
    username,
    email: normalizedEmail,
    password: hashPassword(password),
    authProvider: 'local',
    role: 'creator',
    isActive: true
  })

  const payload = toSessionUser(user)
  req.session.user = payload
  return res.status(201).json({ ...payload, token: signAuthToken(payload) })
}

const login = async (req, res) => {
  const { identifier, email, username, password } = req.body
  const rawLogin = String(identifier || email || username || '').trim()

  if (!rawLogin || !password) {
    return res.status(400).json({ message: 'Email and password are required' })
  }

  const query = rawLogin.includes('@')
    ? { email: rawLogin.toLowerCase() }
    : { $or: [{ username: rawLogin }, { email: rawLogin.toLowerCase() }] }

  const user = await User.findOne(query)
  if (!user || !user.isActive) {
    return res.status(401).json({ message: 'Invalid email or password' })
  }

  if (user.authProvider === 'google' && !user.password) {
    return res.status(400).json({
      message: 'This account uses Google Sign-In. Please continue with Google.'
    })
  }

  const ok = comparePassword(password, user.password)
  if (!ok) {
    return res.status(401).json({ message: 'Invalid email or password' })
  }

  const payload = toSessionUser(user)
  req.session.user = payload
  return res.json({ ...payload, token: signAuthToken(payload) })
}

const verifyGoogleToken = async ({ credential, accessToken }) => {
  if (credential) {
    const resp = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`)
    if (!resp.ok) {
      throw new Error('Invalid Google credential token')
    }
    const data = await resp.json()
    const expectedAud = (process.env.GOOGLE_CLIENT_ID || '').trim()
    if (expectedAud && data.aud !== expectedAud) {
      throw new Error('Google token audience mismatch')
    }
    if (!data.email || data.email_verified === 'false') {
      throw new Error('Google account email is not verified')
    }
    return {
      googleId: String(data.sub),
      email: String(data.email).toLowerCase(),
      name: String(data.name || data.given_name || '').trim(),
      avatarUrl: String(data.picture || '').trim()
    }
  }

  if (accessToken) {
    const resp = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` }
    })
    if (!resp.ok) {
      throw new Error('Invalid Google access token')
    }
    const data = await resp.json()
    if (!data.email || data.email_verified === false) {
      throw new Error('Google account email is not verified')
    }
    return {
      googleId: String(data.sub),
      email: String(data.email).toLowerCase(),
      name: String(data.name || data.given_name || '').trim(),
      avatarUrl: String(data.picture || '').trim()
    }
  }

  throw new Error('Missing Google authentication token')
}

const googleAuth = async (req, res) => {
  const { credential, accessToken } = req.body || {}
  if (!credential && !accessToken) {
    return res.status(400).json({ message: 'Google token is required' })
  }

  let profile
  try {
    profile = await verifyGoogleToken({ credential, accessToken })
  } catch (err) {
    return res.status(401).json({ message: err.message || 'Google sign-in failed' })
  }

  let user = await User.findOne({
    $or: [{ googleId: profile.googleId }, { email: profile.email }]
  })

  if (user) {
    if (!user.isActive) {
      return res.status(403).json({ message: 'This account has been deactivated' })
    }
    let changed = false
    if (!user.googleId) {
      user.googleId = profile.googleId
      changed = true
    }
    if (!user.avatarUrl && profile.avatarUrl) {
      user.avatarUrl = profile.avatarUrl
      changed = true
    }
    if (!user.name && profile.name) {
      user.name = profile.name
      changed = true
    }
    if (!user.emailVerified) {
      user.emailVerified = true
      changed = true
    }
    if (changed) await user.save()
  } else {
    const username = await generateUniqueUsername(profile.name || profile.email.split('@')[0])
    user = await User.create({
      name: profile.name || username,
      username,
      email: profile.email,
      authProvider: 'google',
      googleId: profile.googleId,
      avatarUrl: profile.avatarUrl,
      emailVerified: true,
      role: 'creator',
      isActive: true
    })
  }

  const payload = toSessionUser(user)
  req.session.user = payload
  return res.json({ ...payload, token: signAuthToken(payload) })
}

const logout = (req, res) => {
  if (!req.session) return res.json({ message: 'Logged out' })
  req.session.destroy(() => {
    res.clearCookie('connect.sid')
    res.json({ message: 'Logged out' })
  })
}

const me = async (req, res) => {
  if (!req.session || !req.session.user || !req.session.user.id) {
    return res.status(401).json({ message: 'Unauthorized' })
  }

  try {
    const user = await User.findById(req.session.user.id)
    if (user && user.isActive) {
      const payload = toSessionUser(user)
      if (Object.prototype.propertyIsEnumerable.call(req.session, 'user')) {
        req.session.user = payload
      }
      return res.json({ ...payload, token: signAuthToken(payload) })
    }
  } catch {
    // Fall back to session object if fallback dev ID is used
  }

  return res.json({ ...req.session.user, token: signAuthToken(req.session.user) })
}

const updateProfile = async (req, res) => {
  const { name, username } = req.body || {}
  const user = await User.findById(req.session.user.id)
  if (!user) return res.status(404).json({ message: 'User not found' })

  if (typeof name === 'string' && name.trim()) {
    user.name = name.trim().slice(0, 80)
  }

  if (typeof username === 'string' && username.trim()) {
    const cleaned = username.trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '')
    if (cleaned.length < 3) {
      return res.status(400).json({ message: 'Username must be at least 3 valid characters' })
    }
    if (cleaned !== user.username) {
      const taken = await User.exists({ username: cleaned, _id: { $ne: user._id } })
      if (taken) {
        return res.status(409).json({ message: 'Username is already taken' })
      }
      user.username = cleaned
    }
  }

  await user.save()
  const payload = toSessionUser(user)
  req.session.user = payload
  return res.json({ ...payload, token: signAuthToken(payload) })
}

const getEntitlements = async (req, res) => {
  const user = await User.findById(req.session.user.id).lean()
  if (!user) return res.status(404).json({ message: 'User not found' })

  const entitlements = await getUserEntitlements(user)
  return res.json({
    ...entitlements,
    availablePlans: Object.values(PLANS)
  })
}

const createUser = async (req, res) => {
  const { username, password, role = 'creator', email = '', name = '' } = req.body
  if (!username || !password) {
    return res.status(400).json({ message: 'Username and password are required' })
  }

  const exists = await User.findOne({ username: String(username).trim() })
  if (exists) {
    return res.status(400).json({ message: 'User already exists' })
  }

  const hashed = hashPassword(password)
  const user = await User.create({
    name: String(name || username).trim(),
    username: String(username).trim(),
    password: hashed,
    authProvider: 'local',
    role,
    email: email ? String(email).trim().toLowerCase() : undefined
  })

  return res.status(201).json({
    id: user._id.toString(),
    name: user.name,
    username: user.username,
    role: user.role,
    email: user.email || '',
    isActive: user.isActive
  })
}

const listUsers = async (req, res) => {
  const users = await User.find({}, '_id name username role email authProvider subscription isActive createdAt updatedAt')
    .sort({ createdAt: -1 })
  return res.json(users)
}

const updatePassword = async (req, res) => {
  const { currentPassword, newPassword } = req.body
  if (!newPassword || String(newPassword).length < 8) {
    return res.status(400).json({ message: 'New password must be at least 8 characters long' })
  }

  const user = await User.findById(req.session.user.id)
  if (!user) return res.status(404).json({ message: 'User not found' })

  if (user.password) {
    if (!currentPassword || !comparePassword(currentPassword, user.password)) {
      return res.status(400).json({ message: 'Current password is incorrect' })
    }
  }

  user.password = hashPassword(newPassword)
  await user.save()
  return res.json({ success: true })
}

const setActive = async (req, res) => {
  const { userId, isActive } = req.body
  if (!userId || typeof isActive !== 'boolean') {
    return res.status(400).json({ message: 'Invalid userId or isActive' })
  }

  const user = await User.findByIdAndUpdate(userId, { isActive }, { new: true })
  if (!user) return res.status(404).json({ message: 'User not found' })

  return res.json({
    id: user._id.toString(),
    username: user.username,
    role: user.role,
    isActive: user.isActive
  })
}

module.exports = {
  authConfig,
  register,
  login,
  googleAuth,
  logout,
  me,
  updateProfile,
  getEntitlements,
  createUser,
  listUsers,
  updatePassword,
  setActive
}
