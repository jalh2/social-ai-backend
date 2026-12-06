const { execFile } = require('child_process')
const { promisify } = require('util')
const path = require('path')
const fs = require('fs')

const execFileAsync = promisify(execFile)

const CLIPS_DIR = path.join(__dirname, '..', 'uploads', 'clips')

const ALLOWED_DOMAINS = [
  'youtube.com',
  'youtu.be',
  'instagram.com',
  'facebook.com',
  'fb.watch',
  'x.com',
  'twitter.com',
  'tiktok.com'
]

const isAllowedMediaUrl = (rawUrl = '') => {
  try {
    const parsed = new URL(String(rawUrl).trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    return ALLOWED_DOMAINS.some(d => host === d || host.endsWith(`.${d}`))
  } catch {
    return false
  }
}

const detectMediaPlatform = (rawUrl = '') => {
  const lower = String(rawUrl).toLowerCase()
  if (lower.includes('youtube.com') || lower.includes('youtu.be')) return 'youtube'
  if (lower.includes('instagram.com')) return 'instagram'
  if (lower.includes('facebook.com') || lower.includes('fb.watch')) return 'facebook'
  if (lower.includes('x.com') || lower.includes('twitter.com')) return 'x'
  if (lower.includes('tiktok.com')) return 'tiktok'
  return 'video'
}

const resolveYtDlpBinary = () => {
  if (process.env.YTDLP_PATH && fs.existsSync(process.env.YTDLP_PATH)) {
    return process.env.YTDLP_PATH
  }
  const localAppData = process.env.LOCALAPPDATA || ''
  if (localAppData) {
    const candidates = [
      path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'yt-dlp.exe'),
      path.join(localAppData, 'Microsoft', 'WinGet', 'Packages', 'yt-dlp.yt-dlp_Microsoft.Winget.Source_8wekyb3d8bbwe', 'yt-dlp.exe')
    ]
    for (const c of candidates) {
      if (fs.existsSync(c)) return c
    }
  }
  return 'yt-dlp'
}

const sanitizeBaseName = (title = 'clip') =>
  String(title || 'clip')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'clip'

const downloadClip = async ({ url, title = 'clip' }) => {
  if (!isAllowedMediaUrl(url)) {
    const err = new Error('URL domain is not in the allowed media list (YouTube, Instagram, Facebook, X/Twitter, TikTok).')
    err.statusCode = 400
    throw err
  }

  fs.mkdirSync(CLIPS_DIR, { recursive: true })

  const baseName = `${Date.now()}-${sanitizeBaseName(title)}`
  const outputTemplate = path.join(CLIPS_DIR, `${baseName}.%(ext)s`)
  const expectedMp4 = path.join(CLIPS_DIR, `${baseName}.mp4`)

  const args = [
    url,
    '--no-playlist',
    '-f', 'bv*[height<=1080][ext=mp4]+ba[ext=m4a]/b[height<=1080][ext=mp4]/bv*+ba/b',
    '--merge-output-format', 'mp4',
    '-o', outputTemplate
  ]

  if (process.env.YTDLP_COOKIES_FILE && fs.existsSync(process.env.YTDLP_COOKIES_FILE)) {
    args.push('--cookies', process.env.YTDLP_COOKIES_FILE)
  }

  const binary = resolveYtDlpBinary()
  await execFileAsync(binary, args, {
    timeout: 180000,
    maxBuffer: 10 * 1024 * 1024
  })

  // Find actual created file (usually .mp4)
  let finalFile = expectedMp4
  if (!fs.existsSync(finalFile)) {
    const matches = fs.readdirSync(CLIPS_DIR).filter(f => f.startsWith(baseName))
    if (!matches.length) {
      throw new Error('yt-dlp finished but no output clip file was found.')
    }
    finalFile = path.join(CLIPS_DIR, matches[0])
  }

  const fileName = path.basename(finalFile)
  const stats = fs.statSync(finalFile)

  return {
    fileName,
    localUrl: `/uploads/clips/${encodeURIComponent(fileName)}`,
    fileSizeBytes: stats.size
  }
}

const deleteLocalClipFile = (fileName) => {
  if (!fileName) return
  const safeName = path.basename(fileName)
  const target = path.join(CLIPS_DIR, safeName)
  if (fs.existsSync(target)) {
    try {
      fs.unlinkSync(target)
    } catch {
      // ignore unlink errors
    }
  }
}

module.exports = {
  isAllowedMediaUrl,
  detectMediaPlatform,
  resolveYtDlpBinary,
  downloadClip,
  deleteLocalClipFile
}
