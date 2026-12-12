const express = require('express')
const { requireAuth } = require('../middleware/auth')
const {
  listNiches,
  createNiche,
  updateNiche,
  deleteNiche,
  discoverNicheSources
} = require('../controllers/nicheController')

const router = express.Router()

router.use(requireAuth)

router.get('/', listNiches)
router.post('/', createNiche)
router.patch('/:id', updateNiche)
router.delete('/:id', deleteNiche)
router.post('/:id/discover-sources', discoverNicheSources)

module.exports = router
