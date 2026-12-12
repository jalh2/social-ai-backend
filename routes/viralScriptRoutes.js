const express = require('express')
const router = express.Router()
const {
  analyzePost,
  generateVariations,
  rewriteScene,
  listViralScripts,
  getViralScript,
  updateViralScript,
  deleteViralScript
} = require('../controllers/viralScriptController')
const { requireAuth } = require('../middleware/auth')

router.post('/analyze', requireAuth, analyzePost)
router.post('/:id/generate-variations', requireAuth, generateVariations)
router.post('/:id/rewrite-scene', requireAuth, rewriteScene)
router.get('/', requireAuth, listViralScripts)
router.get('/:id', requireAuth, getViralScript)
router.put('/:id', requireAuth, updateViralScript)
router.delete('/:id', requireAuth, deleteViralScript)

module.exports = router
