const express = require('express')
const router = express.Router()
const {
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
} = require('../controllers/userController')
const { requireAuth, requireRole } = require('../middleware/auth')

router.get('/auth-config', authConfig)
router.post('/register', register)
router.post('/login', login)
router.post('/google', googleAuth)
router.post('/logout', logout)
router.get('/me', me)

router.patch('/profile', requireAuth, updateProfile)
router.patch('/password', requireAuth, updatePassword)
router.get('/entitlements', requireAuth, getEntitlements)

router.post('/', requireAuth, requireRole(['admin']), createUser)
router.get('/', requireAuth, requireRole(['admin']), listUsers)
router.patch('/status', requireAuth, requireRole(['admin']), setActive)

module.exports = router
