const express = require('express')
const multer = require('multer')
const router = express.Router()
const {
  getCreatorKit,
  addHeadshot,
  deleteHeadshot,
  saveStylePreset,
  deleteStylePreset
} = require('../controllers/creatorKitController')
const { requireAuth } = require('../middleware/auth')

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/^image\/(jpeg|jpg|png|webp|avif)$/i.test(file.mimetype)) {
      cb(null, true)
    } else {
      cb(new Error('Only JPG, PNG, WebP, or AVIF images are allowed.'))
    }
  }
})

router.get('/', requireAuth, getCreatorKit)
router.post('/headshots', requireAuth, upload.single('image'), addHeadshot)
router.delete('/headshots/:headshotId', requireAuth, deleteHeadshot)
router.post('/styles', requireAuth, saveStylePreset)
router.delete('/styles/:styleId', requireAuth, deleteStylePreset)

module.exports = router
