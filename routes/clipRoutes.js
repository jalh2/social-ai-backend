const express = require('express')
const fs = require('fs')
const path = require('path')
const multer = require('multer')
const router = express.Router()
const {
  requestDownload,
  retryDownload,
  uploadClipFile,
  listClips,
  serveClipFile,
  deleteClip
} = require('../controllers/clipController')
const { CLIPS_DIR } = require('../adapters/mediaDownloader')
const { requireAuth } = require('../middleware/auth')

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    try {
      fs.mkdirSync(CLIPS_DIR, { recursive: true })
      cb(null, CLIPS_DIR)
    } catch (err) {
      cb(err)
    }
  },
  filename: (req, file, cb) => {
    const ext = (path.extname(file.originalname || '') || '.mp4').toLowerCase().replace(/[^.a-z0-9]/g, '') || '.mp4'
    const base = path
      .basename(file.originalname || 'clip', path.extname(file.originalname || ''))
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 42) || 'clip'
    cb(null, `${Date.now()}-${base}${ext}`)
  }
})

const upload = multer({
  storage,
  limits: { fileSize: 250 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/^(video\/(mp4|webm|quicktime|x-m4v)|image\/(jpeg|jpg|png|webp))$/i.test(file.mimetype)) {
      cb(null, true)
    } else {
      cb(new Error('Only MP4, WebM, MOV video files or JPG/PNG/WebP images are supported.'))
    }
  }
})

router.post('/download', requireAuth, requestDownload)
router.post('/upload', requireAuth, upload.single('file'), uploadClipFile)
router.post('/:id/retry', requireAuth, retryDownload)
router.post('/:id/upload', requireAuth, upload.single('file'), uploadClipFile)
router.get('/', requireAuth, listClips)
router.get('/:id/file', requireAuth, serveClipFile)
router.delete('/:id', requireAuth, deleteClip)

module.exports = router
