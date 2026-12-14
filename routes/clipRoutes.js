const express = require('express')
const router = express.Router()
const {
  requestDownload,
  retryDownload,
  listClips,
  serveClipFile,
  deleteClip
} = require('../controllers/clipController')
const { requireAuth } = require('../middleware/auth')

router.post('/download', requireAuth, requestDownload)
router.post('/:id/retry', requireAuth, retryDownload)
router.get('/', requireAuth, listClips)
router.get('/:id/file', requireAuth, serveClipFile)
router.delete('/:id', requireAuth, deleteClip)

module.exports = router
