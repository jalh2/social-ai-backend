const express = require('express')
const multer = require('multer')
const router = express.Router()
const {
  processSubject,
  aiTeardrop,
  aiEnhance4k,
  generateThumbnail,
  generateSplitThumbnail,
  extractStyle,
  generateStyleMatch,
  suggestHooks,
  listThumbnails,
  serveThumbnailFile,
  removeThumbnail
} = require('../controllers/thumbnailController')
const { requireAuth } = require('../middleware/auth')

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 30 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/^image\/(jpeg|jpg|png|webp|avif)$/i.test(file.mimetype)) {
      cb(null, true)
    } else {
      cb(new Error('Only JPG, PNG, WebP, or AVIF images are allowed.'))
    }
  }
})

router.post('/prepare-subject', requireAuth, upload.single('image'), processSubject)
router.post('/ai-teardrop', requireAuth, upload.single('image'), aiTeardrop)
router.post('/ai-enhance', requireAuth, upload.single('image'), aiEnhance4k)
router.post('/generate', requireAuth, upload.single('image'), generateThumbnail)
router.post(
  '/generate-split',
  requireAuth,
  upload.fields([{ name: 'image1', maxCount: 1 }, { name: 'image2', maxCount: 1 }]),
  generateSplitThumbnail
)
router.post('/extract-style', requireAuth, upload.single('styleRef'), extractStyle)
router.post(
  '/generate-style-match',
  requireAuth,
  upload.fields([{ name: 'styleRef', maxCount: 1 }, { name: 'creatorAssets', maxCount: 3 }]),
  generateStyleMatch
)
router.post('/suggest-hooks', requireAuth, suggestHooks)
router.get('/', requireAuth, listThumbnails)
router.get('/:fileName/file', requireAuth, serveThumbnailFile)
router.delete('/:fileName', requireAuth, removeThumbnail)

module.exports = router
