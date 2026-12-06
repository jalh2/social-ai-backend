const express = require('express')
const router = express.Router()
const {
  login,
  logout,
  me,
  createUser,
  listUsers,
  updatePassword,
  setActive
} = require('../controllers/userController')
const { requireAuth, requireRole } = require('../middleware/auth')

router.post('/login', login)
router.post('/logout', logout)
router.get('/me', me)
router.patch('/password', requireAuth, updatePassword)

router.post('/', requireAuth, requireRole(['admin']), createUser)
router.get('/', requireAuth, requireRole(['admin']), listUsers)
router.patch('/status', requireAuth, requireRole(['admin']), setActive)

module.exports = router
