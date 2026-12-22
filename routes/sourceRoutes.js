const express = require('express')
const router = express.Router()
const {
  listSources,
  seedSources,
  resolveSourceHandles,
  createSource,
  updateSource,
  deleteSource,
  bulkToggleSources,
  getSourceFeedHandler,
  crawlSourceFeedHandler,
  analyzeSourcePerformanceHandler,
  verifySingleSource,
  verifyBatchSources
} = require('../controllers/sourceController')
const { requireAuth } = require('../middleware/auth')

router.get('/', requireAuth, listSources)
router.post('/seed', requireAuth, seedSources)
router.post('/resolve-handles', requireAuth, resolveSourceHandles)
router.post('/verify-batch', requireAuth, verifyBatchSources)
router.patch('/bulk-toggle', requireAuth, bulkToggleSources)
router.post('/', requireAuth, createSource)
router.get('/:id/feed', requireAuth, getSourceFeedHandler)
router.post('/:id/crawl-feed', requireAuth, crawlSourceFeedHandler)
router.post('/:id/analyze-performance', requireAuth, analyzeSourcePerformanceHandler)
router.post('/:id/verify', requireAuth, verifySingleSource)
router.patch('/:id', requireAuth, updateSource)
router.delete('/:id', requireAuth, deleteSource)

module.exports = router
