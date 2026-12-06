const express = require('express')
const router = express.Router()
const {
  researchTopic,
  listHeadlines,
  listStories,
  getStory,
  deleteStory,
  updateStoryItem,
  addManualItem
} = require('../controllers/storyController')
const { requireAuth } = require('../middleware/auth')

router.post('/research', requireAuth, researchTopic)
router.get('/headlines', requireAuth, listHeadlines)
router.get('/', requireAuth, listStories)
router.get('/:id', requireAuth, getStory)
router.delete('/:id', requireAuth, deleteStory)
router.patch('/:id/items/:uid', requireAuth, updateStoryItem)
router.post('/:id/manual-item', requireAuth, addManualItem)

module.exports = router
