const User = require('../models/userModel')

const FALLBACK_ADMIN = {
  id: '000000000000000000000001',
  username: 'admin',
  role: 'admin',
  email: 'admin@socialai.local'
}

let cachedAdmin = null

const resolveDefaultAdmin = async () => {
  if (cachedAdmin) return cachedAdmin
  try {
    const admin = await User.findOne({ role: 'admin', isActive: true }).select('_id username role email')
    if (admin) {
      cachedAdmin = {
        id: admin._id.toString(),
        username: admin.username,
        role: admin.role,
        email: admin.email || ''
      }
      return cachedAdmin
    }
  } catch {
    // Fall back to static dev admin ObjectId if DB lookup fails
  }
  return FALLBACK_ADMIN
}

const autoLoginAdmin = async (req, res, next) => {
  if (process.env.AUTO_LOGIN_ADMIN === 'false') return next()
  if (req.session && !req.session.user) {
    req.session.user = await resolveDefaultAdmin()
  }
  return next()
}

const requireAuth = (req, res, next) => {
  if (req.session && req.session.user && req.session.user.id) return next()
  return res.status(401).json({ message: 'Unauthorized' })
}

const requireRole = roles => (req, res, next) => {
  if (!(req.session && req.session.user && req.session.user.role)) {
    return res.status(401).json({ message: 'Unauthorized' })
  }
  if (!roles.includes(req.session.user.role)) {
    return res.status(403).json({ message: 'Forbidden' })
  }
  return next()
}

module.exports = { autoLoginAdmin, requireAuth, requireRole }
