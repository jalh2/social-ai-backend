const express = require('express')
const multer = require('multer')
const router = express.Router()
const {
  processSubject,
  generateThumbnail,
  generateSplitThumbnail,
  listThumbnails,
  serveThumbnailFile,
  removeThumbnail
} = require('../controllers/thumbnailController')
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

router.post('/prepare-subject', requireAuth, upload.single('image'), processSubject)
router.post('/generate', requireAuth, upload.single('image'), generateThumbnail)
router.post(
  '/generate-split',
  requireAuth,
  upload.fields([{ name: 'image1', maxCount: 1 }, { name: 'image2', maxCount: 1 }]),
  generateSplitThumbnail
)
router.get('/', requireAuth, listThumbnails)
router.get('/:fileName/file', requireAuth, serveThumbnailFile)
router.delete('/:fileName', requireAuth, removeThumbnail)

module.exports = router
