const { execFile } = require('child_process')
const { promisify } = require('util')
const path = require('path')
const fs = require('fs')
const os = require('os')
const { Readable } = require('stream')
const { pipeline } = require('stream/promises')
const sharp = require('sharp')
let ffmpegStaticPath = ''
try {
  ffmpegStaticPath = require('ffmpeg-static') || ''
} catch {
  ffmpegStaticPath = ''
}
const { isPrivateOrLocalHost, normalizeMediaSourceUrl } = require('../utils/handleValidator')
const { isApifyConfigured, getActorId, runActorSync } = require('../utils/apifyClient')

const execFileAsync = promisify(execFile)

const CLIPS_DIR = path.join(__dirname, '..', 'uploads', 'clips')
const BIN_DIR = path.join(__dirname, '..', 'uploads', '.bin')
const TEMP_COOKIES_PATH = path.join(__dirname, '..', 'uploads', '.ytdlp-cookies.txt')

const ALLOWED_DOMAINS = [
  'youtube.com',
  'youtu.be',
  'instagram.com',
  'instagr.am',
  'facebook.com',
  'fb.watch',
  'fb.com',
  'x.com',
  'twitter.com',
  'tiktok.com'
]

const TRUSTED_CDN_DOMAINS = [
  'cdninstagram.com',
  'fbcdn.net',
  'twimg.com',
  'tiktokcdn.com',
  'tiktokcdn-us.com',
  'tiktokv.com',
  'byteoversea.com',
  'ibytedtos.com',
  'muscdn.com',
  'ytimg.com',
  'ggpht.com',
  'googlevideo.com',
  'apify.com'
]

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const MAX_VIDEO_BYTES = 250 * 1024 * 1024 // 250 MB
const MAX_IMAGE_BYTES = 25 * 1024 * 1024  // 25 MB

const matchesDomainList = (host, list) =>
  list.some(d => host === d || host.endsWith(`.${d}`))

const isAllowedMediaUrl = (rawUrl = '') => {
  try {
    const parsed = new URL(String(rawUrl).trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    if (isPrivateOrLocalHost(host)) return false
    return matchesDomainList(host, ALLOWED_DOMAINS)
  } catch {
    return false
  }
}

const isSafeDirectCdnUrl = (rawUrl = '') => {
  try {
    const parsed = new URL(String(rawUrl).trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    if (isPrivateOrLocalHost(host)) return false
    return matchesDomainList(host, TRUSTED_CDN_DOMAINS) || matchesDomainList(host, ALLOWED_DOMAINS)
  } catch {
    return false
  }
}

const isSafePublicImageUrl = (rawUrl = '') => {
  try {
    const parsed = new URL(String(rawUrl).trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    return !isPrivateOrLocalHost(host)
  } catch {
    return false
  }
}

const detectMediaPlatform = (rawUrl = '') => {
  const lower = String(rawUrl).toLowerCase()
  if (lower.includes('youtube.com') || lower.includes('youtu.be') || lower.includes('ytimg.com')) return 'youtube'
  if (lower.includes('instagram.com') || lower.includes('instagr.am') || lower.includes('cdninstagram.com')) return 'instagram'
  if (lower.includes('facebook.com') || lower.includes('fb.watch') || lower.includes('fb.com') || lower.includes('fbcdn.net')) return 'facebook'
  if (lower.includes('x.com') || lower.includes('twitter.com') || lower.includes('twimg.com')) return 'x'
  if (lower.includes('tiktok.com') || lower.includes('tiktokcdn') || lower.includes('tiktokv.com')) return 'tiktok'
  return 'video'
}

const getPlatformReferer = (platform = '') => {
  switch (platform) {
    case 'tiktok':
      return 'https://www.tiktok.com/'
    case 'instagram':
      return 'https://www.instagram.com/'
    case 'x':
      return 'https://x.com/'
    case 'facebook':
      return 'https://www.facebook.com/'
    case 'youtube':
      return 'https://www.youtube.com/'
    default:
      return ''
  }
}

let cachedYtDlpBinary = ''
let cachedYtDlpVersion = ''
let ytDlpBootstrapPromise = null

const resolveFfmpegBinary = () => {
  const candidates = [
    process.env.FFMPEG_PATH,
    ffmpegStaticPath,
    process.platform !== 'win32' ? '/usr/local/bin/ffmpeg' : '',
    process.platform !== 'win32' ? '/usr/bin/ffmpeg' : ''
  ].filter(Boolean)

  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      if (process.platform !== 'win32') {
        try { fs.chmodSync(cand, 0o755) } catch {}
      }
      return cand
    }
  }
  return ''
}

const getStandaloneYtDlpAssetName = () => {
  if (process.platform === 'win32') return 'yt-dlp.exe'
  if (process.platform === 'darwin') return 'yt-dlp_macos'
  if (process.arch === 'arm64') return 'yt-dlp_linux_aarch64'
  return 'yt-dlp_linux'
}

const getManagedYtDlpPath = () => {
  const exeName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'
  try {
    fs.mkdirSync(BIN_DIR, { recursive: true })
    return path.join(BIN_DIR, exeName)
  } catch {
    const fallbackDir = path.join(os.tmpdir(), 'social-ai-bin')
    fs.mkdirSync(fallbackDir, { recursive: true })
    return path.join(fallbackDir, exeName)
  }
}

const resolveYtDlpBinary = () => {
  if (cachedYtDlpBinary) return cachedYtDlpBinary
  if (process.env.YTDLP_PATH && fs.existsSync(process.env.YTDLP_PATH)) {
    return process.env.YTDLP_PATH
  }
  const managed = path.join(BIN_DIR, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp')
  if (fs.existsSync(managed)) {
    return managed
  }
  if (process.platform !== 'win32') {
    for (const unixCand of ['/usr/local/bin/yt-dlp', '/usr/bin/yt-dlp']) {
      if (fs.existsSync(unixCand)) return unixCand
    }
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

const probeBinaryVersion = async (binPath) => {
  try {
    const { stdout } = await execFileAsync(binPath, ['--version'], { timeout: 8000 })
    const ver = String(stdout || '').trim()
    return ver || ''
  } catch {
    return ''
  }
}

/**
 * Resolves a working yt-dlp binary, automatically downloading the standalone
 * OS-native release binary (e.g. yt-dlp_linux on Render's Node runtime) if missing.
 */
const ensureYtDlpBinary = async () => {
  if (cachedYtDlpBinary) {
    if (cachedYtDlpBinary === 'yt-dlp' || fs.existsSync(cachedYtDlpBinary)) {
      return cachedYtDlpBinary
    }
    cachedYtDlpBinary = ''
  }

  if (ytDlpBootstrapPromise) {
    return ytDlpBootstrapPromise
  }

  ytDlpBootstrapPromise = (async () => {
    // 1. Check explicit path, local cached binary, or OS standard locations first
    const candidate = resolveYtDlpBinary()
    const existingVer = await probeBinaryVersion(candidate)
    if (existingVer) {
      cachedYtDlpBinary = candidate
      cachedYtDlpVersion = existingVer
      return candidate
    }

    // 2. Download standalone self-contained yt-dlp binary (no Python needed on Render Node runtime)
    const assetName = getStandaloneYtDlpAssetName()
    const downloadUrl = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${assetName}`
    const targetPath = getManagedYtDlpPath()
    const tempPath = `${targetPath}.${Date.now()}.tmp`

    const res = await fetch(downloadUrl, {
      method: 'GET',
      headers: { 'User-Agent': BROWSER_UA },
      redirect: 'follow',
      signal: AbortSignal.timeout(60000)
    })

    if (!res.ok || !res.body) {
      throw new Error(`Failed to auto-bootstrap yt-dlp (${assetName}): HTTP ${res.status}`)
    }

    const outStream = fs.createWriteStream(tempPath, { mode: 0o755 })
    await pipeline(Readable.fromWeb(res.body), outStream)

    const stats = fs.statSync(tempPath)
    if (stats.size < 1_000_000) {
      try { fs.unlinkSync(tempPath) } catch {}
      throw new Error(`Downloaded yt-dlp binary (${assetName}) was unexpectedly small (${stats.size} bytes)`)
    }

    if (process.platform !== 'win32') {
      fs.chmodSync(tempPath, 0o755)
    }
    fs.renameSync(tempPath, targetPath)
    if (process.platform !== 'win32') {
      try { fs.chmodSync(targetPath, 0o755) } catch {}
    }

    const ver = await probeBinaryVersion(targetPath)
    if (!ver) {
      throw new Error(`Bootstrapped yt-dlp binary at ${targetPath} failed --version check`)
    }

    cachedYtDlpBinary = targetPath
    cachedYtDlpVersion = ver
    return targetPath
  })()

  try {
    return await ytDlpBootstrapPromise
  } finally {
    ytDlpBootstrapPromise = null
  }
}

const getMediaToolsStatus = () => {
  const ffmpegBin = resolveFfmpegBinary()
  return {
    ytDlpReady: Boolean(cachedYtDlpBinary),
    ytDlpVersion: cachedYtDlpVersion || null,
    ffmpegReady: Boolean(ffmpegBin)
  }
}

const resolveCookiesFilePath = () => {
  if (process.env.YTDLP_COOKIES_FILE && fs.existsSync(process.env.YTDLP_COOKIES_FILE)) {
    return process.env.YTDLP_COOKIES_FILE
  }
  const b64 = String(process.env.YTDLP_COOKIES_BASE64 || '').trim()
  if (b64) {
    try {
      const decoded = Buffer.from(b64, 'base64').toString('utf8')
      if (decoded.includes('\t')) {
        fs.mkdirSync(path.dirname(TEMP_COOKIES_PATH), { recursive: true })
        fs.writeFileSync(TEMP_COOKIES_PATH, decoded, { encoding: 'utf8', mode: 0o600 })
        return TEMP_COOKIES_PATH
      }
    } catch {
      // ignore malformed base64 cookies
    }
  }
  return ''
}

const sanitizeBaseName = (title = 'clip') =>
  String(title || 'clip')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'clip'

/**
 * Checks if a candidate URL looks like an actual binary media asset rather than a social HTML post page.
 */
const isDirectBinaryCandidateUrl = (candidateUrl = '', sourcePostUrl = '') => {
  const cleanCand = String(candidateUrl || '').trim()
  if (!cleanCand || !isSafeDirectCdnUrl(cleanCand)) return false

  if (sourcePostUrl && normalizeMediaSourceUrl(cleanCand) === normalizeMediaSourceUrl(sourcePostUrl)) {
    return false
  }

  try {
    const parsed = new URL(cleanCand)
    const host = parsed.hostname.toLowerCase()
    const pathname = parsed.pathname.toLowerCase()

    // Main social web domains without explicit binary extension are HTML pages
    if (matchesDomainList(host, ['youtube.com', 'youtu.be'])) return false
    if (
      matchesDomainList(host, ['instagram.com', 'instagr.am', 'x.com', 'twitter.com', 'tiktok.com', 'facebook.com', 'fb.watch', 'fb.com']) &&
      !/\.(mp4|m4v|mov|webm|jpg|jpeg|png|webp)$/i.test(pathname)
    ) {
      return false
    }

    return true
  } catch {
    return false
  }
}

/**
 * Inspects magic bytes to ensure downloaded video is an actual MP4/MOV/WebM container (not an HTML error page).
 */
const hasValidVideoMagicBytes = (filePath) => {
  try {
    const fd = fs.openSync(filePath, 'r')
    const buf = Buffer.alloc(32)
    const bytesRead = fs.readSync(fd, buf, 0, 32, 0)
    fs.closeSync(fd)
    if (bytesRead < 12) return false

    // ISO BMFF / MP4 / MOV ('ftyp' at offset 4)
    if (buf.slice(4, 8).toString('ascii') === 'ftyp') return true
    // WebM / Matroska EBML header (1A 45 DF A3)
    if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true
    // MPEG-TS sync byte (0x47)
    if (buf[0] === 0x47 && buf[188 % 32] !== undefined) {
      const asText = buf.toString('utf8').toLowerCase()
      if (asText.includes('<!doctype') || asText.includes('<html')) return false
    }
    const prefix = buf.slice(0, 16).toString('utf8').trim().toLowerCase()
    if (prefix.startsWith('<') || prefix.startsWith('{')) return false
    return false
  } catch {
    return false
  }
}

/**
 * Tier 1: Direct HTTPS stream download from a scraped CDN MP4 URL.
 */
const tryDirectVideoDownload = async ({ directUrl, platform, baseName }) => {
  const tempPath = path.join(CLIPS_DIR, `${baseName}.part`)
  const finalPath = path.join(CLIPS_DIR, `${baseName}.mp4`)

  const headers = {
    'User-Agent': BROWSER_UA,
    Accept: 'video/mp4,video/*;q=0.9,*/*;q=0.8'
  }
  const referer = getPlatformReferer(platform)
  if (referer) headers.Referer = referer

  try {
    const res = await fetch(directUrl, {
      method: 'GET',
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(45000)
    })

    if (!res.ok || !res.body) {
      return null
    }

    const ct = String(res.headers.get('content-type') || '').toLowerCase()
    if (ct.includes('text/html') || ct.includes('application/json') || ct.includes('text/plain') || ct.startsWith('image/')) {
      return null
    }

    const cl = Number(res.headers.get('content-length') || 0)
    if (cl > MAX_VIDEO_BYTES) {
      throw new Error('Remote video exceeds maximum allowed size (250 MB).')
    }

    const outStream = fs.createWriteStream(tempPath)
    let downloadedBytes = 0
    const nodeReadable = Readable.fromWeb(res.body)

    nodeReadable.on('data', (chunk) => {
      downloadedBytes += chunk.length
      if (downloadedBytes > MAX_VIDEO_BYTES) {
        nodeReadable.destroy(new Error('Remote video exceeds maximum allowed size (250 MB).'))
      }
    })

    await pipeline(nodeReadable, outStream)

    if (downloadedBytes < 8192 || !hasValidVideoMagicBytes(tempPath)) {
      try { fs.unlinkSync(tempPath) } catch {}
      return null
    }

    fs.renameSync(tempPath, finalPath)
    const stats = fs.statSync(finalPath)
    const fileName = path.basename(finalPath)

    return {
      fileName,
      localUrl: `/uploads/clips/${encodeURIComponent(fileName)}`,
      fileSizeBytes: stats.size,
      assetKind: 'video',
      mimeType: 'video/mp4',
      tierUsed: 'direct_cdn'
    }
  } catch {
    try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath) } catch {}
    return null
  }
}

/**
 * Downloads and normalizes an image asset (.jpg) using sharp.
 */
const downloadImageAsset = async ({ imageUrl, fallbackUrl = '', platform = '', title = 'image' }) => {
  const candidates = [imageUrl, fallbackUrl].map(u => String(u || '').trim()).filter(isSafePublicImageUrl)
  if (!candidates.length) {
    const err = new Error('No valid image URL available for this post.')
    err.statusCode = 422
    throw err
  }

  fs.mkdirSync(CLIPS_DIR, { recursive: true })
  const baseName = `${Date.now()}-${sanitizeBaseName(title)}`
  const finalPath = path.join(CLIPS_DIR, `${baseName}.jpg`)

  const headers = {
    'User-Agent': BROWSER_UA,
    Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
  }
  const referer = getPlatformReferer(platform)
  if (referer) headers.Referer = referer

  let lastErr = null
  for (const targetUrl of candidates) {
    try {
      const res = await fetch(targetUrl, {
        method: 'GET',
        headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(20000)
      })
      if (!res.ok) {
        lastErr = new Error(`Image fetch returned HTTP ${res.status}`)
        continue
      }
      const ct = String(res.headers.get('content-type') || '').toLowerCase()
      if (ct.includes('text/html') || ct.includes('application/json')) {
        lastErr = new Error('Image URL returned HTML instead of an image')
        continue
      }
      const arrBuf = await res.arrayBuffer()
      if (!arrBuf || arrBuf.byteLength < 256 || arrBuf.byteLength > MAX_IMAGE_BYTES) {
        lastErr = new Error('Downloaded image buffer size was invalid')
        continue
      }

      await sharp(Buffer.from(arrBuf))
        .rotate()
        .jpeg({ quality: 92, mozjpeg: true })
        .toFile(finalPath)

      const stats = fs.statSync(finalPath)
      const fileName = path.basename(finalPath)
      return {
        fileName,
        localUrl: `/uploads/clips/${encodeURIComponent(fileName)}`,
        fileSizeBytes: stats.size,
        assetKind: 'image',
        mimeType: 'image/jpeg',
        tierUsed: 'direct_image'
      }
    } catch (err) {
      lastErr = err
    }
  }

  const err = new Error(lastErr?.message || 'Failed to download image asset.')
  err.statusCode = 502
  throw err
}

const isNoVideoInPostError = (rawMessage = '') => {
  const lower = String(rawMessage || '').toLowerCase()
  return (
    lower.includes('no video formats found') ||
    lower.includes('no video could be found') ||
    lower.includes("there's no video") ||
    lower.includes('there is no video') ||
    lower.includes('not a video') ||
    lower.includes('unable to extract video url')
  )
}

const formatDownloadError = (err, platform = '') => {
  const raw = String(err?.stderr || err?.message || 'Download failed').trim()
  const lower = raw.toLowerCase()

  if (isNoVideoInPostError(lower)) {
    return 'This post does not contain a video clip (it appears to be a text or static image post).'
  }
  if (lower.includes('sign in to confirm') || lower.includes('confirm you’re not a bot') || lower.includes("confirm you're not a bot")) {
    return 'YouTube bot check blocked this server IP. Add YTDLP_COOKIES_FILE (or YTDLP_COOKIES_BASE64) or YTDLP_PROXY in backend/.env.'
  }
  if (lower.includes('login required') || lower.includes('rate-limit reached') || lower.includes('requested content is not available')) {
    return `${platform ? platform.toUpperCase() : 'Platform'} requires authentication for this URL. Configure APIFY_API_TOKEN or YTDLP_COOKIES_FILE in backend/.env.`
  }
  if (lower.includes('private video') || lower.includes('this account is private')) {
    return 'This post/video is private and cannot be downloaded.'
  }
  if (lower.includes('video unavailable') || lower.includes('404') || lower.includes('does not exist')) {
    return 'Source media is unavailable or has been deleted (404).'
  }

  // Strip noisy WARNING lines and return concise ERROR line if present
  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const errLine = lines.find(l => /^error:/i.test(l))
  return (errLine || lines[lines.length - 1] || 'Download failed').slice(0, 300)
}

let jsRuntimesFlagSupported = true

/**
 * Tier 2: Hardened yt-dlp execution with automatic flag fallback and H.264/AAC MP4 preference.
 */
const runYtDlpDownload = async ({ url, baseName, platform }) => {
  const outputTemplate = path.join(CLIPS_DIR, `${baseName}.%(ext)s`)
  const expectedMp4 = path.join(CLIPS_DIR, `${baseName}.mp4`)

  const buildArgs = (includeJsRuntime) => {
    const args = [
      url,
      '--no-playlist',
      '--force-ipv4',
      '--socket-timeout', '25',
      '--retries', '2',
      '--fragment-retries', '2',
      '--user-agent', BROWSER_UA,
      '-f', 'bv*[height<=1080][vcodec^=avc1]+ba[acodec^=mp4a]/bv*[height<=1080][ext=mp4]+ba[ext=m4a]/b[height<=1080][ext=mp4]/bv*+ba/b',
      '--merge-output-format', 'mp4',
      '-o', outputTemplate
    ]

    if (includeJsRuntime) {
      args.push('--js-runtimes', 'node')
    }

    const ffmpegBin = resolveFfmpegBinary()
    if (ffmpegBin) {
      args.push('--ffmpeg-location', ffmpegBin)
    }

    const referer = getPlatformReferer(platform)
    if (referer) {
      args.push('--add-header', `Referer:${referer}`)
    }

    if (process.env.YTDLP_PROXY && String(process.env.YTDLP_PROXY).trim()) {
      args.push('--proxy', String(process.env.YTDLP_PROXY).trim())
    }

    const cookiesFile = resolveCookiesFilePath()
    if (cookiesFile) {
      args.push('--cookies', cookiesFile)
    }

    return args
  }

  const binary = await ensureYtDlpBinary()

  try {
    await execFileAsync(binary, buildArgs(jsRuntimesFlagSupported), {
      timeout: 150000,
      maxBuffer: 10 * 1024 * 1024
    })
  } catch (err) {
    const stderr = String(err?.stderr || err?.message || '')
    if (jsRuntimesFlagSupported && stderr.includes('no such option: --js-runtimes')) {
      jsRuntimesFlagSupported = false
      await execFileAsync(binary, buildArgs(false), {
        timeout: 150000,
        maxBuffer: 10 * 1024 * 1024
      })
    } else {
      throw err
    }
  }

  let finalFile = expectedMp4
  if (!fs.existsSync(finalFile)) {
    const matches = fs.readdirSync(CLIPS_DIR).filter(f => f.startsWith(baseName) && !f.endsWith('.part'))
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
    fileSizeBytes: stats.size,
    assetKind: 'video',
    mimeType: 'video/mp4',
    tierUsed: 'yt_dlp'
  }
}

/**
 * Tier 3: Apify single-post resolution fallback when yt-dlp is blocked on IG/TikTok/X/FB.
 */
const tryApifyMediaFallback = async ({ url, platform, baseName, title, allowImageFallback }) => {
  if (!isApifyConfigured()) return null
  if (!['instagram', 'tiktok', 'x', 'facebook'].includes(platform)) return null

  try {
    // For TikTok, clockworks/tiktok-scraper with shouldDownloadVideos: true stores an unblocked MP4 in Apify KV store
    if (platform === 'tiktok') {
      const actorId = getActorId('tiktok')
      const rawPosts = await runActorSync(
        actorId,
        {
          postURLs: [url],
          resultsPerPage: 1,
          shouldDownloadVideos: true,
          shouldDownloadCovers: false
        },
        { timeoutSecs: 38, maxItems: 1 }
      )
      const first = rawPosts[0]
      const kvVideoUrl = first?.mediaUrls?.[0] || first?.videoMeta?.downloadAddr || ''
      if (kvVideoUrl && isDirectBinaryCandidateUrl(kvVideoUrl, url)) {
        const downloaded = await tryDirectVideoDownload({ directUrl: kvVideoUrl, platform, baseName })
        if (downloaded) {
          return { ...downloaded, tierUsed: 'apify_kv_video' }
        }
      }
    }

    const { fetchSinglePostByUrl } = require('../services/aggregatorService')
    const item = await fetchSinglePostByUrl(url)
    if (!item) return null

    if (item.mediaType === 'video' && item.mediaUrl && isDirectBinaryCandidateUrl(item.mediaUrl, url)) {
      const downloaded = await tryDirectVideoDownload({
        directUrl: item.mediaUrl,
        platform,
        baseName
      })
      if (downloaded) {
        return { ...downloaded, tierUsed: 'apify_cdn_fallback' }
      }
    }

    if ((item.mediaType === 'image' || item.mediaType === 'carousel') && allowImageFallback) {
      return await downloadImageAsset({
        imageUrl: item.mediaUrl || item.thumbnailUrl,
        fallbackUrl: item.thumbnailUrl,
        platform,
        title
      })
    }

    if (item.mediaType === 'article' || item.mediaType === 'image' || item.mediaType === 'carousel') {
      const nonVideoErr = new Error(
        `This ${platform.toUpperCase()} post is ${item.mediaType === 'article' ? 'text-only' : `an ${item.mediaType}`} and has no video stream to download.`
      )
      nonVideoErr.statusCode = 422
      nonVideoErr.isDefinitiveNonVideo = true
      throw nonVideoErr
    }
  } catch (err) {
    if (err.isDefinitiveNonVideo) throw err
  }

  return null
}

/**
 * Unified 3-tier asset downloader supporting both videos (.mp4) and images (.jpg).
 */
const downloadClip = async ({
  url,
  title = 'clip',
  directMediaUrl = '',
  thumbnailUrl = '',
  mediaType = '',
  preferImage = false,
  allowImageFallback = false
}) => {
  const normalizedType = String(mediaType || '').toLowerCase()
  const platform = detectMediaPlatform(url || directMediaUrl || thumbnailUrl)

  // Handle explicit image / carousel downloads cleanly via sharp instead of yt-dlp
  if (preferImage || normalizedType === 'image' || normalizedType === 'carousel') {
    const primaryImg = isDirectBinaryCandidateUrl(directMediaUrl, url) ? directMediaUrl : thumbnailUrl
    if (primaryImg || thumbnailUrl) {
      return downloadImageAsset({
        imageUrl: primaryImg || thumbnailUrl,
        fallbackUrl: thumbnailUrl,
        platform,
        title
      })
    }
    if (isAllowedMediaUrl(url) && isApifyConfigured()) {
      const apifyImg = await tryApifyMediaFallback({
        url,
        platform,
        baseName: `${Date.now()}-${sanitizeBaseName(title)}`,
        title,
        allowImageFallback: true
      })
      if (apifyImg) return apifyImg
    }
    const err = new Error('This post is an image/carousel without a downloadable image URL.')
    err.statusCode = 422
    throw err
  }

  if (normalizedType === 'article' && !isDirectBinaryCandidateUrl(directMediaUrl, url)) {
    // Only block if it's not a video platform watch URL (e.g. text-only X/FB post or news article)
    const lowerUrl = String(url || '').toLowerCase()
    const looksLikeExplicitVideoUrl =
      lowerUrl.includes('youtube.com/watch') ||
      lowerUrl.includes('youtube.com/shorts') ||
      lowerUrl.includes('youtu.be/') ||
      lowerUrl.includes('tiktok.com/') ||
      lowerUrl.includes('/reel/') ||
      lowerUrl.includes('fb.watch')
    if (!looksLikeExplicitVideoUrl) {
      if (allowImageFallback && thumbnailUrl) {
        return downloadImageAsset({ imageUrl: thumbnailUrl, platform, title })
      }
      const err = new Error('This item is a text/article post and does not contain a video clip.')
      err.statusCode = 422
      throw err
    }
  }

  if (!isAllowedMediaUrl(url)) {
    const err = new Error('URL domain is not in the allowed media list (YouTube, Instagram, Facebook, X/Twitter, TikTok).')
    err.statusCode = 400
    throw err
  }

  fs.mkdirSync(CLIPS_DIR, { recursive: true })
  const baseName = `${Date.now()}-${sanitizeBaseName(title)}`

  // Tier 1: Direct CDN MP4 stream if already extracted by Apify
  if (directMediaUrl && isDirectBinaryCandidateUrl(directMediaUrl, url)) {
    const directResult = await tryDirectVideoDownload({
      directUrl: directMediaUrl,
      platform,
      baseName
    })
    if (directResult) {
      return directResult
    }
  }

  // Tier 2: Hardened yt-dlp
  let ytDlpErr = null
  try {
    return await runYtDlpDownload({ url, baseName, platform })
  } catch (err) {
    ytDlpErr = err
  }

  // If yt-dlp explicitly reported no video in the post and caller allows image fallback (e.g. asset bundle)
  if (isNoVideoInPostError(ytDlpErr?.stderr || ytDlpErr?.message) && allowImageFallback && (directMediaUrl || thumbnailUrl)) {
    try {
      return await downloadImageAsset({
        imageUrl: isDirectBinaryCandidateUrl(directMediaUrl, url) ? directMediaUrl : thumbnailUrl,
        fallbackUrl: thumbnailUrl,
        platform,
        title
      })
    } catch {
      // continue to Tier 3
    }
  }

  // Tier 3: Apify single-post media resolution fallback
  const apifyFallback = await tryApifyMediaFallback({
    url,
    platform,
    baseName,
    title,
    allowImageFallback
  })
  if (apifyFallback) {
    return apifyFallback
  }

  const friendlyMessage = formatDownloadError(ytDlpErr, platform)
  const finalErr = new Error(friendlyMessage)
  finalErr.statusCode = isNoVideoInPostError(ytDlpErr?.stderr || ytDlpErr?.message) ? 422 : 502
  throw finalErr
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
  CLIPS_DIR,
  isAllowedMediaUrl,
  isSafePublicImageUrl,
  detectMediaPlatform,
  resolveFfmpegBinary,
  resolveYtDlpBinary,
  ensureYtDlpBinary,
  getMediaToolsStatus,
  downloadClip,
  downloadImageAsset,
  deleteLocalClipFile
}
