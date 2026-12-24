const express = require('express')
const router = express.Router()
const {
  adminLogin,
  getAdminSession,
  getAdminOverview,
  getAdminAccountDetail,
  updateAdminAccount,
  listAdminUsageEvents
} = require('../controllers/adminController')
const { extractTokenFromRequest, verifyAuthToken } = require('../utils/authToken')

/**
 * Protects Admin Panel routes with a signed admin Bearer token (issued by POST /api/admin/login),
 * or an optional X-Admin-Secret header if ADMIN_PANEL_SECRET is configured in backend/.env.
 */
const requireAdminPanelAuth = (req, res, next) => {
  const configuredSecret = String(process.env.ADMIN_PANEL_SECRET || '').trim()
  if (configuredSecret) {
    const provided = String(req.headers['x-admin-secret'] || req.query.secret || '').trim()
    if (provided && provided === configuredSecret) {
      req.adminUser = { id: 'admin-secret', username: 'admin', name: 'Admin', role: 'admin' }
      return next()
    }
  }

  const token = extractTokenFromRequest(req)
  if (token) {
    const decoded = verifyAuthToken(token)
    if (decoded && decoded.role === 'admin') {
      req.adminUser = decoded
      return next()
    }
  }

  return res.status(401).json({ message: 'Admin authentication required.' })
}

router.post('/login', adminLogin)

router.use(requireAdminPanelAuth)

router.get('/session', getAdminSession)
router.get('/overview', getAdminOverview)
router.get('/accounts/:id', getAdminAccountDetail)
router.patch('/accounts/:id', updateAdminAccount)
router.get('/events', listAdminUsageEvents)

module.exports = router
