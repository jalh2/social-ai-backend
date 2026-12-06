const express = require('express')
const router = express.Router()
const {
  generateScript,
  listScripts,
  getScript,
  updateScript,
  regenerateBeat,
  downloadAllAssets,
  deleteScript
} = require('../controllers/scriptController')
const { requireAuth } = require('../middleware/auth')

router.post('/generate', requireAuth, generateScript)
router.get('/', requireAuth, listScripts)
router.get('/:id', requireAuth, getScript)
router.get('/:id/assets-bundle', requireAuth, downloadAllAssets)
router.put('/:id', requireAuth, updateScript)
router.post('/:id/beats/:beatNumber/regenerate', requireAuth, regenerateBeat)
router.delete('/:id', requireAuth, deleteScript)

module.exports = router
