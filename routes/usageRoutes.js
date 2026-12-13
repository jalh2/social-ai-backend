const express = require('express')
const router = express.Router()
const { getUsageSummaryHandler } = require('../controllers/usageController')
const { requireAuth } = require('../middleware/auth')

router.get('/summary', requireAuth, getUsageSummaryHandler)

module.exports = router
