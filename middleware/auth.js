const User = require('../models/userModel')
const { extractTokenFromRequest, verifyAuthToken } = require('../utils/authToken')

const FALLBACK_ADMIN = {
  id: '000000000000000000000001',
  name: 'Admin',
  username: 'admin',
  role: 'admin',
  email: 'admin@socialai.local',
  authProvider: 'local',
  planId: 'free'
}

let cachedAdmin = null

const resolveDefaultAdmin = async () => {
  if (cachedAdmin) return cachedAdmin
  try {
    const admin = await User.findOne({ role: 'admin', isActive: true }).select('_id name username role email authProvider avatarUrl subscription')
    if (admin) {
      cachedAdmin = {
        id: admin._id.toString(),
        name: admin.name || admin.username,
        username: admin.username,
        role: admin.role,
        email: admin.email || '',
        authProvider: admin.authProvider || 'local',
        avatarUrl: admin.avatarUrl || '',
        planId: admin.subscription?.planId || 'free'
      }
      return cachedAdmin
    }
  } catch {
    // Fall back to static dev admin ObjectId if DB lookup fails
  }
  return FALLBACK_ADMIN
}

const autoLoginAdmin = async (req, res, next) => {
  if (process.env.AUTO_LOGIN_ADMIN !== 'true') return next()
  if (req.session && !req.session.user) {
    req.session.user = await resolveDefaultAdmin()
  }
  return next()
}

const attachTokenUser = (req, res, next) => {
  if (req.session && req.session.user && req.session.user.id) {
    req.user = { ...req.session.user, _id: req.session.user.id }
    return next()
  }

  const token = extractTokenFromRequest(req)
  if (!token) return next()

  const decoded = verifyAuthToken(token)
  if (!decoded || !decoded.id) return next()

  req.user = { ...decoded, _id: decoded.id }
  if (req.session) {
    // Non-enumerable so express-session does not persist empty sessions to MongoDB on every Bearer request
    Object.defineProperty(req.session, 'user', {
      value: decoded,
      enumerable: false,
      writable: true,
      configurable: true
    })
  } else {
    req.session = { user: decoded }
  }
  return next()
}

const requireAuth = (req, res, next) => {
  const currentUser = (req.session && req.session.user) || req.user
  if (currentUser && currentUser.id) {
    req.user = { ...currentUser, _id: currentUser.id }
    return next()
  }
  return res.status(401).json({ message: 'Unauthorized' })
}

const requireRole = roles => (req, res, next) => {
  const currentUser = (req.session && req.session.user) || req.user
  if (!(currentUser && currentUser.role)) {
    return res.status(401).json({ message: 'Unauthorized' })
  }
  if (!roles.includes(currentUser.role)) {
    return res.status(403).json({ message: 'Forbidden' })
  }
  return next()
}

module.exports = { autoLoginAdmin, attachTokenUser, requireAuth, requireRole }
