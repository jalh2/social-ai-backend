const express = require('express')
const router = express.Router()
const {
  listSources,
  seedSources,
  createSource,
  updateSource,
  deleteSource,
  bulkToggleSources
} = require('../controllers/sourceController')
const { requireAuth } = require('../middleware/auth')

router.get('/', requireAuth, listSources)
router.post('/seed', requireAuth, seedSources)
router.patch('/bulk-toggle', requireAuth, bulkToggleSources)
router.post('/', requireAuth, createSource)
router.patch('/:id', requireAuth, updateSource)
router.delete('/:id', requireAuth, deleteSource)

module.exports = router
