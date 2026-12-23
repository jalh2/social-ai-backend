const express = require('express')
const router = express.Router()
const {
  getAdminOverview,
  getAdminAccountDetail,
  updateAdminAccount,
  listAdminUsageEvents
} = require('../controllers/adminController')

/**
 * Open by default for frictionless Admin Panel access (no login required).
 * If ADMIN_PANEL_SECRET is optionally configured in backend/.env later, enforces X-Admin-Secret.
 */
const optionalAdminSecretGuard = (req, res, next) => {
  const configuredSecret = String(process.env.ADMIN_PANEL_SECRET || '').trim()
  if (!configuredSecret) return next()

  const provided = String(req.headers['x-admin-secret'] || req.query.secret || '').trim()
  if (provided && provided === configuredSecret) return next()

  return res.status(401).json({ message: 'Valid admin secret required.' })
}

router.use(optionalAdminSecretGuard)

router.get('/overview', getAdminOverview)
router.get('/accounts/:id', getAdminAccountDetail)
router.patch('/accounts/:id', updateAdminAccount)
router.get('/events', listAdminUsageEvents)

module.exports = router
