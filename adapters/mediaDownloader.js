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
const {
  DEFAULT_REACTION_CLIP_SEC,
  MAX_REACTION_CLIP_SEC,
  normalizeClipSection
} = require('../utils/clipSection')

const execFileAsync = promisify(execFile)

const CLIPS_DIR = path.join(__dirname, '..', 'uploads', 'clips')
const PRIMARY_BIN_DIR = path.join(__dirname, '..', '.bin')
const FALLBACK_BIN_DIR = path.join(__dirname, '..', 'uploads', '.bin')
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
  'apify.com',
  'apifyusercontent.com'
]

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const MAX_VIDEO_BYTES = 250 * 1024 * 1024 // 250 MB
const MAX_IMAGE_BYTES = 25 * 1024 * 1024  // 25 MB
const MAX_BINARY_AGE_DAYS = 150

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

let cachedRunner = null
let cachedPython3Cmd = null
let ytDlpBootstrapPromise = null

const buildExecEnv = () => {
  const nodeDir = path.dirname(process.execPath)
  const sep = process.platform === 'win32' ? ';' : ':'
  const currentPath = process.env.PATH || process.env.Path || ''
  const nextPath = currentPath.includes(nodeDir) ? currentPath : `${nodeDir}${sep}${currentPath}`

  const env = {
    ...process.env,
    PATH: nextPath
  }
  if (process.platform !== 'win32') {
    const writableTmp = path.join(os.tmpdir(), 'social-ai-ytdlp-tmp')
    try {
      fs.mkdirSync(writableTmp, { recursive: true })
      env.TMPDIR = writableTmp
    } catch {
      // keep default TMPDIR
    }
  }
  return env
}

const findWinGetFfmpegBinary = () => {
  if (process.platform !== 'win32') return ''
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  const linkPath = path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe')
  if (fs.existsSync(linkPath)) return linkPath

  const packagesDir = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages')
  if (!fs.existsSync(packagesDir)) return ''
  try {
    const gyanDirs = fs
      .readdirSync(packagesDir, { withFileTypes: true })
      .filter(d => d.isDirectory() && d.name.toLowerCase().startsWith('gyan.ffmpeg'))
      .map(d => path.join(packagesDir, d.name))

    const queue = gyanDirs.map(dir => ({ dir, depth: 0 }))
    while (queue.length > 0) {
      const { dir, depth } = queue.shift()
      let entries = []
      try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
      for (const entry of entries) {
        const full = path.join(dir, entry.name)
        if (entry.isFile() && entry.name.toLowerCase() === 'ffmpeg.exe') return full
        if (entry.isDirectory() && depth < 4) queue.push({ dir: full, depth: depth + 1 })
      }
    }
  } catch {
    // ignore
  }
  return ''
}

const resolveFfmpegBinary = () => {
  const candidates = [
    process.env.FFMPEG_PATH,
    ffmpegStaticPath,
    findWinGetFfmpegBinary(),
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

const resolveWritableBinDir = () => {
  for (const dir of [PRIMARY_BIN_DIR, FALLBACK_BIN_DIR, path.join(os.tmpdir(), 'social-ai-bin')]) {
    try {
      fs.mkdirSync(dir, { recursive: true })
      const probeFile = path.join(dir, `.write-test-${process.pid}`)
      fs.writeFileSync(probeFile, 'ok')
      fs.unlinkSync(probeFile)
      return dir
    } catch {
      // try next directory
    }
  }
  return os.tmpdir()
}

const probePython3 = async () => {
  if (process.platform === 'win32') return ''
  if (cachedPython3Cmd !== null) return cachedPython3Cmd

  for (const cmd of ['python3', '/usr/bin/python3', '/usr/local/bin/python3']) {
    try {
      const { stdout } = await execFileAsync(cmd, ['--version'], { timeout: 6000 })
      if (/python\s+3\./i.test(String(stdout || ''))) {
        cachedPython3Cmd = cmd
        return cmd
      }
    } catch {
      // try next candidate
    }
  }
  cachedPython3Cmd = ''
  return ''
}

const isVersionRecentEnough = (verStr = '') => {
  const m = String(verStr || '').trim().match(/^(\d{4})\.(\d{2})\.(\d{2})/)
  if (!m) return true
  const releaseDate = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
  if (Number.isNaN(releaseDate.getTime())) return true
  const ageDays = (Date.now() - releaseDate.getTime()) / (24 * 3600 * 1000)
  return ageDays <= MAX_BINARY_AGE_DAYS
}

const probeRunnerVersion = async (cmd, prefixArgs = [], timeoutMs = 25000) => {
  try {
    const { stdout } = await execFileAsync(cmd, [...prefixArgs, '--version'], {
      timeout: timeoutMs,
      env: buildExecEnv()
    })
    const ver = String(stdout || '').trim().split(/\r?\n/)[0].trim()
    return { ok: Boolean(ver), version: ver, error: '' }
  } catch (err) {
    const detail = String(err?.stderr || err?.message || 'exec failed').trim().slice(0, 220)
    return { ok: false, version: '', error: detail }
  }
}

const getStandaloneYtDlpAssetName = () => {
  if (process.platform === 'win32') return 'yt-dlp.exe'
  if (process.platform === 'darwin') return 'yt-dlp_macos'
  if (process.arch === 'arm64') return 'yt-dlp_linux_aarch64'
  return 'yt-dlp_linux'
}

const downloadGitHubAsset = async (assetName, targetPath, minBytes = 1_000_000) => {
  const downloadUrl = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${assetName}`
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`

  const res = await fetch(downloadUrl, {
    method: 'GET',
    headers: { 'User-Agent': BROWSER_UA },
    redirect: 'follow',
    signal: AbortSignal.timeout(60000)
  })

  if (!res.ok || !res.body) {
    throw new Error(`Failed to download ${assetName} from GitHub: HTTP ${res.status}`)
  }

  const outStream = fs.createWriteStream(tempPath, { mode: 0o755 })
  await pipeline(Readable.fromWeb(res.body), outStream)

  const stats = fs.statSync(tempPath)
  if (stats.size < minBytes) {
    try { fs.unlinkSync(tempPath) } catch {}
    throw new Error(`Downloaded ${assetName} was unexpectedly small (${stats.size} bytes)`)
  }

  if (process.platform !== 'win32') {
    try { fs.chmodSync(tempPath, 0o755) } catch {}
  }
  try {
    if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath)
  } catch {}
  fs.renameSync(tempPath, targetPath)
  if (process.platform !== 'win32') {
    try { fs.chmodSync(targetPath, 0o755) } catch {}
  }
}

/**
 * Resolves a verified, up-to-date yt-dlp runner:
 *  - On Linux/macOS (including Render's Native Node runtime): prefers `python3` + the 3 MB `yt-dlp`
 *    zipapp (~0.3s startup even on 0.1 vCPU, immune to `/tmp` or `/opt` `noexec` PyInstaller failures).
 *  - Falls back to standalone OS-native binary (`yt-dlp.exe` on Windows, `yt-dlp_linux` if python3 missing)
 *    with a 35s cold-probe timeout and automatic stale-binary replacement.
 */
const ensureYtDlpRunner = async () => {
  if (cachedRunner) {
    const fileToCheck = cachedRunner.filePath
    if (!fileToCheck || fs.existsSync(fileToCheck)) {
      return cachedRunner
    }
    cachedRunner = null
  }

  if (ytDlpBootstrapPromise) {
    return ytDlpBootstrapPromise
  }

  ytDlpBootstrapPromise = (async () => {
    const py3 = await probePython3()

    // 1. Explicit YTDLP_PATH override in .env
    if (process.env.YTDLP_PATH && fs.existsSync(process.env.YTDLP_PATH)) {
      const p = process.env.YTDLP_PATH
      const probe = await probeRunnerVersion(p, [], 25000)
      if (probe.ok) {
        cachedRunner = { cmd: p, prefixArgs: [], filePath: p, displayPath: p, version: probe.version }
        return cachedRunner
      }
      if (py3) {
        const pyProbe = await probeRunnerVersion(py3, [p], 20000)
        if (pyProbe.ok) {
          cachedRunner = { cmd: py3, prefixArgs: [p], filePath: p, displayPath: `${py3} ${p}`, version: pyProbe.version }
          return cachedRunner
        }
      }
    }

    // 2. Managed `.bin` directory (populated by `postinstall` or previous runtime bootstrap)
    const binDirs = [PRIMARY_BIN_DIR, FALLBACK_BIN_DIR, path.join(os.tmpdir(), 'social-ai-bin')]
    for (const dir of binDirs) {
      if (py3) {
        const zipPath = path.join(dir, 'yt-dlp-zipapp')
        if (fs.existsSync(zipPath)) {
          const probe = await probeRunnerVersion(py3, [zipPath], 20000)
          if (probe.ok && isVersionRecentEnough(probe.version)) {
            cachedRunner = {
              cmd: py3,
              prefixArgs: [zipPath],
              filePath: zipPath,
              displayPath: `${py3} ${zipPath}`,
              version: probe.version
            }
            return cachedRunner
          }
        }
      }

      const binName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'
      const binPath = path.join(dir, binName)
      if (fs.existsSync(binPath)) {
        // If python3 is available and binPath happens to be a zipapp, test via python3 first (fast & noexec-safe)
        if (py3) {
          const pyProbe = await probeRunnerVersion(py3, [binPath], 15000)
          if (pyProbe.ok && isVersionRecentEnough(pyProbe.version)) {
            cachedRunner = {
              cmd: py3,
              prefixArgs: [binPath],
              filePath: binPath,
              displayPath: `${py3} ${binPath}`,
              version: pyProbe.version
            }
            return cachedRunner
          }
        }
        const directProbe = await probeRunnerVersion(binPath, [], 30000)
        if (directProbe.ok && isVersionRecentEnough(directProbe.version)) {
          cachedRunner = {
            cmd: binPath,
            prefixArgs: [],
            filePath: binPath,
            displayPath: binPath,
            version: directProbe.version
          }
          return cachedRunner
        }
      }
    }

    // 3. System-installed yt-dlp (e.g. Docker `/usr/local/bin/yt-dlp`), ONLY if recent enough
    if (process.platform !== 'win32') {
      for (const sysCand of ['/usr/local/bin/yt-dlp', '/usr/bin/yt-dlp']) {
        if (fs.existsSync(sysCand)) {
          const probe = py3
            ? await probeRunnerVersion(py3, [sysCand], 15000)
            : await probeRunnerVersion(sysCand, [], 25000)
          if (probe.ok && isVersionRecentEnough(probe.version)) {
            cachedRunner = py3
              ? { cmd: py3, prefixArgs: [sysCand], filePath: sysCand, displayPath: `${py3} ${sysCand}`, version: probe.version }
              : { cmd: sysCand, prefixArgs: [], filePath: sysCand, displayPath: sysCand, version: probe.version }
            return cachedRunner
          }
        }
      }
    }

    // 4. Auto-bootstrap latest release from GitHub
    const targetDir = resolveWritableBinDir()

    // 4A. On Linux/macOS with python3: download lightweight 3 MB `yt-dlp` zipapp (fast, 0.1-CPU friendly, noexec-safe)
    if (py3) {
      const zipTarget = path.join(targetDir, 'yt-dlp-zipapp')
      try {
        await downloadGitHubAsset('yt-dlp', zipTarget, 1_500_000)
        const probe = await probeRunnerVersion(py3, [zipTarget], 25000)
        if (probe.ok) {
          cachedRunner = {
            cmd: py3,
            prefixArgs: [zipTarget],
            filePath: zipTarget,
            displayPath: `${py3} ${zipTarget}`,
            version: probe.version
          }
          return cachedRunner
        }
        try { fs.unlinkSync(zipTarget) } catch {}
      } catch {
        try { if (fs.existsSync(zipTarget)) fs.unlinkSync(zipTarget) } catch {}
      }
    }

    // 4B. Standalone OS binary (`yt-dlp.exe` on Windows, `yt-dlp_linux` fallback if python3 unavailable)
    const assetName = getStandaloneYtDlpAssetName()
    const exeTarget = path.join(targetDir, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp-standalone')
    await downloadGitHubAsset(assetName, exeTarget, 2_000_000)

    const probe = await probeRunnerVersion(exeTarget, [], 35000)
    if (!probe.ok) {
      try { fs.unlinkSync(exeTarget) } catch {}
      throw new Error(`Bootstrapped ${assetName} at ${exeTarget} failed verification: ${probe.error || 'unknown error'}`)
    }

    cachedRunner = {
      cmd: exeTarget,
      prefixArgs: [],
      filePath: exeTarget,
      displayPath: exeTarget,
      version: probe.version
    }
    return cachedRunner
  })()

  try {
    return await ytDlpBootstrapPromise
  } finally {
    ytDlpBootstrapPromise = null
  }
}

const ensureYtDlpBinary = async () => {
  const runner = await ensureYtDlpRunner()
  return runner.displayPath
}

const resolveYtDlpBinary = () => (cachedRunner ? cachedRunner.displayPath : 'yt-dlp')

const isApifyMediaFallbackEnabled = () => {
  if (!isApifyConfigured()) return false
  const raw = String(process.env.ALLOW_APIFY_MEDIA_DOWNLOAD ?? 'true').trim().toLowerCase()
  return raw !== 'false' && raw !== '0' && raw !== 'no' && raw !== 'off'
}

const getMediaToolsStatus = () => {
  const ffmpegBin = resolveFfmpegBinary()
  return {
    ytDlpReady: Boolean(cachedRunner),
    ytDlpVersion: cachedRunner?.version || null,
    ytDlpRunner: cachedRunner?.displayPath || null,
    ffmpegReady: Boolean(ffmpegBin),
    apifyMediaFallbackEnabled: isApifyMediaFallbackEnabled()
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

const hasValidVideoMagicBytes = (filePath) => {
  try {
    const fd = fs.openSync(filePath, 'r')
    const buf = Buffer.alloc(32)
    const bytesRead = fs.readSync(fd, buf, 0, 32, 0)
    fs.closeSync(fd)
    if (bytesRead < 12) return false

    if (buf.slice(4, 8).toString('ascii') === 'ftyp') return true
    if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true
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

const trimLocalVideoWithFfmpeg = async ({ inputPath, outputPath, clipStartSec, clipEndSec }) => {
  const ffmpegBin = resolveFfmpegBinary()
  if (!ffmpegBin || typeof clipStartSec !== 'number' || typeof clipEndSec !== 'number') {
    return false
  }
  const durationSec = Math.max(1, Number((clipEndSec - clipStartSec).toFixed(2)))
  await execFileAsync(
    ffmpegBin,
    [
      '-y',
      '-ss', String(clipStartSec),
      '-i', inputPath,
      '-t', String(durationSec),
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '23',
      '-threads', '2',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-movflags', '+faststart',
      outputPath
    ],
    { timeout: 90000, maxBuffer: 8 * 1024 * 1024, env: buildExecEnv() }
  )
  return fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0
}

const tryDirectVideoDownload = async ({ directUrl, platform, baseName, clipStartSec = null, clipEndSec = null }) => {
  const tempPath = path.join(CLIPS_DIR, `${baseName}.part`)
  const rawPath = path.join(CLIPS_DIR, `${baseName}-raw.mp4`)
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

    if (typeof clipStartSec === 'number' && typeof clipEndSec === 'number' && resolveFfmpegBinary()) {
      fs.renameSync(tempPath, rawPath)
      try {
        const trimmed = await trimLocalVideoWithFfmpeg({
          inputPath: rawPath,
          outputPath: finalPath,
          clipStartSec,
          clipEndSec
        })
        if (!trimmed) {
          fs.renameSync(rawPath, finalPath)
        }
      } catch {
        if (fs.existsSync(rawPath) && !fs.existsSync(finalPath)) {
          fs.renameSync(rawPath, finalPath)
        }
      } finally {
        try { if (fs.existsSync(rawPath)) fs.unlinkSync(rawPath) } catch {}
      }
    } else {
      fs.renameSync(tempPath, finalPath)
    }
    const stats = fs.statSync(finalPath)
    const fileName = path.basename(finalPath)

    return {
      fileName,
      localUrl: `/uploads/clips/${encodeURIComponent(fileName)}`,
      fileSizeBytes: stats.size,
      assetKind: 'video',
      mimeType: 'video/mp4',
      tierUsed: 'direct_cdn',
      clipStartSec,
      clipEndSec
    }
  } catch {
    try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath) } catch {}
    try { if (fs.existsSync(rawPath)) fs.unlinkSync(rawPath) } catch {}
    return null
  }
}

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
  if (
    lower.includes('sign in to confirm') ||
    lower.includes('confirm you’re not a bot') ||
    lower.includes("confirm you're not a bot") ||
    lower.includes('no player url available') ||
    lower.includes('failed to extract any player response')
  ) {
    return 'YouTube blocked direct cloud server extraction for this video. Please retry or attach the clip manually.'
  }
  if (lower.includes('apify monthly usage limit') || lower.includes('apify_quota_exceeded')) {
    return 'Cloud video fallback quota was reached. Please check your Apify usage limit or attach the clip manually.'
  }
  if (lower.includes('apify auth failed') || lower.includes('apify_auth_failed')) {
    return 'Cloud video fallback authentication failed. Please verify APIFY_API_TOKEN on the backend.'
  }
  if (lower.includes('timed out') || lower.includes('apify_timeout')) {
    return 'Video download timed out while fetching from the source platform. Please try again.'
  }
  if (lower.includes('login required') || lower.includes('rate-limit reached') || lower.includes('requested content is not available')) {
    return `${platform ? platform.toUpperCase() : 'Platform'} blocked direct cloud access for this URL. Please retry or attach the clip manually.`
  }
  if (lower.includes('private video') || lower.includes('this account is private')) {
    return 'This post/video is private and cannot be downloaded.'
  }
  if (lower.includes('video unavailable') || lower.includes('404') || lower.includes('does not exist')) {
    return 'Source media is unavailable or has been deleted (404).'
  }

  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const errLine = lines.find(l => /^error:/i.test(l))
  return (errLine || lines[lines.length - 1] || 'Download failed').slice(0, 300)
}

let jsRuntimesFlagSupported = true

/**
 * Tier 2: Hardened yt-dlp execution with JS-less `ios_producer` YouTube extraction
 * (bypasses datacenter webpage bot walls & missing `PLAYER_JS_URL`), multi-pass retry,
 * and Full-HD vertical (1080x1920) + horizontal (1920x1080) H.264/AAC MP4 preference.
 */
const runYtDlpDownload = async ({ url, baseName, platform, clipStartSec = null, clipEndSec = null }) => {
  const outputTemplate = path.join(CLIPS_DIR, `${baseName}.%(ext)s`)
  const expectedMp4 = path.join(CLIPS_DIR, `${baseName}.mp4`)
  const cookiesFile = resolveCookiesFilePath()
  const ffmpegBin = resolveFfmpegBinary()
  const hasSection =
    typeof clipStartSec === 'number' &&
    typeof clipEndSec === 'number' &&
    clipEndSec > clipStartSec &&
    Boolean(ffmpegBin)

  const buildArgs = ({
    includeJsRuntime = true,
    youtubeExtractorArgs = '',
    includeCookies = true,
    useDownloadSections = hasSection,
    customOutputTemplate = outputTemplate
  } = {}) => {
    const args = [
      '--no-playlist',
      '--force-ipv4',
      '--socket-timeout', '25',
      '--retries', '2',
      '--fragment-retries', '2',
      '-f', 'bv*[width<=1920][height<=1920][vcodec^=avc1]+ba[acodec^=mp4a]/bv*[width<=1920][height<=1920][ext=mp4]+ba[ext=m4a]/b[width<=1920][height<=1920][ext=mp4]/bv*+ba/b',
      '--merge-output-format', 'mp4',
      '-o', customOutputTemplate
    ]

    if (useDownloadSections) {
      args.push('--download-sections', `*${clipStartSec}-${clipEndSec}`, '--force-keyframes-at-cuts')
    } else {
      args.push('--max-filesize', '120M')
    }

    // IMPORTANT: Never force a Desktop Windows User-Agent on YouTube — it breaks yt-dlp's mobile/TV Innertube clients!
    if (platform !== 'youtube') {
      args.push('--user-agent', BROWSER_UA)
      const referer = getPlatformReferer(platform)
      if (referer) {
        args.push('--add-header', `Referer:${referer}`)
      }
    } else if (youtubeExtractorArgs) {
      args.push('--extractor-args', youtubeExtractorArgs)
    }

    if (includeJsRuntime) {
      args.push('--js-runtimes', 'node')
    }

    if (ffmpegBin) {
      args.push('--ffmpeg-location', ffmpegBin)
    }

    if (process.env.YTDLP_PROXY && String(process.env.YTDLP_PROXY).trim()) {
      args.push('--proxy', String(process.env.YTDLP_PROXY).trim())
    }

    if (includeCookies && cookiesFile) {
      args.push('--cookies', cookiesFile)
    }

    args.push('--', url)
    return args
  }

  const runner = await ensureYtDlpRunner()
  const fastFailForFallback = platform === 'youtube' && isApifyMediaFallbackEnabled() && !cookiesFile && !process.env.YTDLP_PROXY
  const execOpts = {
    timeout: fastFailForFallback ? 35000 : 150000,
    maxBuffer: 10 * 1024 * 1024,
    env: buildExecEnv()
  }

  const invoke = async (argOpts) => {
    try {
      return await execFileAsync(
        runner.cmd,
        [...runner.prefixArgs, ...buildArgs({ ...argOpts, includeJsRuntime: jsRuntimesFlagSupported })],
        execOpts
      )
    } catch (err) {
      const stderr = String(err?.stderr || err?.message || '')
      if (jsRuntimesFlagSupported && stderr.includes('no such option: --js-runtimes')) {
        jsRuntimesFlagSupported = false
        return execFileAsync(
          runner.cmd,
          [...runner.prefixArgs, ...buildArgs({ ...argOpts, includeJsRuntime: false })],
          execOpts
        )
      }
      throw err
    }
  }

  if (platform === 'youtube') {
    // Notice: Never use `tv_simply`, `tv`, or `tv_downgraded` without a verified webpage PLAYER_JS_URL,
    // because their `FORCE_STS_SUFFIX` throws `ExtractorError('No player URL available')` on cloud IPs!
    // `ios_producer` requires NO webpage, NO PLAYER_JS_URL, NO visitorData, and NO PO Token, and yields H.264+AAC MP4.
    const passes = cookiesFile
      ? [
          { youtubeExtractorArgs: '', includeCookies: true },
          { youtubeExtractorArgs: 'youtube:player_client=ios_producer;player_skip=webpage,configs,js', includeCookies: false },
          { youtubeExtractorArgs: 'youtube:player_client=ios_producer,mweb,tv_samsung;player_skip=webpage', includeCookies: true }
        ]
      : [
          { youtubeExtractorArgs: 'youtube:player_client=ios_producer;player_skip=webpage,configs,js', includeCookies: false },
          { youtubeExtractorArgs: 'youtube:player_client=ios_producer,mweb,tv_samsung;player_skip=webpage', includeCookies: false },
          { youtubeExtractorArgs: '', includeCookies: false }
        ]

    const errors = []
    let succeeded = false
    for (const passOpts of passes) {
      try {
        await invoke(passOpts)
        succeeded = true
        break
      } catch (err) {
        errors.push(err)
        const stderr = String(err?.stderr || err?.message || '')
        if (isNoVideoInPostError(stderr) || /private video|video unavailable|does not exist/i.test(stderr)) {
          break
        }
      }
    }

    if (!succeeded) {
      // Prefer surfacing an explicit bot-check / private / unavailable message over generic fallback errors
      const botCheckErr = errors.find(e => /sign in to confirm|not a bot/i.test(String(e?.stderr || e?.message || '')))
      throw botCheckErr || errors[0]
    }
  } else {
    try {
      await invoke({ youtubeExtractorArgs: '', includeCookies: true, useDownloadSections: hasSection })
    } catch (nonYtErr) {
      // Fallback for short social CDN URLs (IG/TikTok/X) that reject FFmpeg HTTP range headers:
      // download short clip capped at 120M, immediately trim locally to [clipStartSec, clipEndSec], and delete raw file.
      if (hasSection && !isNoVideoInPostError(nonYtErr?.stderr || nonYtErr?.message)) {
        const rawBase = `${baseName}-raw`
        const rawTemplate = path.join(CLIPS_DIR, `${rawBase}.%(ext)s`)
        await invoke({
          youtubeExtractorArgs: '',
          includeCookies: true,
          useDownloadSections: false,
          customOutputTemplate: rawTemplate
        })
        const rawMatches = fs.readdirSync(CLIPS_DIR).filter(f => f.startsWith(rawBase) && !f.endsWith('.part'))
        if (!rawMatches.length) throw nonYtErr
        const rawPath = path.join(CLIPS_DIR, rawMatches[0])
        try {
          await trimLocalVideoWithFfmpeg({
            inputPath: rawPath,
            outputPath: expectedMp4,
            clipStartSec,
            clipEndSec
          })
        } finally {
          try { fs.unlinkSync(rawPath) } catch {}
        }
      } else {
        throw nonYtErr
      }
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
    tierUsed: 'yt_dlp',
    clipStartSec,
    clipEndSec
  }
}

/**
 * Tier 3: Apify single-post media resolution fallback when yt-dlp is blocked on cloud IPs
 * (including YouTube cloud datacenter IP blocks on Render, plus IG/TikTok/X/FB).
 * Always trims downloaded videos to [clipStartSec, clipEndSec] when FFmpeg is available.
 */
const tryApifyMediaFallback = async ({
  url,
  platform,
  baseName,
  title,
  allowImageFallback,
  clipStartSec = null,
  clipEndSec = null
}) => {
  if (!isApifyConfigured()) return { result: null, error: null }
  if (!['youtube', 'instagram', 'tiktok', 'x', 'facebook'].includes(platform)) return { result: null, error: null }

  let lastError = null

  try {
    if (platform === 'youtube') {
      const ytDlActor = process.env.APIFY_YOUTUBE_DOWNLOADER_ACTOR || 'marielise.dev/youtube-video-downloader'
      const cookiesPath = resolveCookiesFilePath()
      const youtubeCookies = cookiesPath && fs.existsSync(cookiesPath)
        ? fs.readFileSync(cookiesPath, 'utf8')
        : ''

      // Single actor run with residentialProxyMode='fallback': tries free paths first ($0 proxy cost)
      // and only triggers residential proxy if YouTube blocks the free attempt (capped at $0.35).
      const baseInput = {
        urls: [{ url }],
        quality: '720',
        format: 'default',
        residentialProxyMode: 'fallback'
      }
      if (youtubeCookies) baseInput.youtubeCookies = youtubeCookies
      if (process.env.YTDLP_PROXY && String(process.env.YTDLP_PROXY).trim()) {
        baseInput.customProxyUrl = String(process.env.YTDLP_PROXY).trim()
      }

      const rawItems = await runActorSync(
        ytDlActor,
        baseInput,
        { actorTimeoutSecs: 180, timeoutSecs: 65, maxItems: 1, maxTotalChargeUsd: 0.35 }
      )
      const first = rawItems[0]
      const kvVideoUrl = first?.downloadUrl || first?.videoUrl || first?.url || ''
      if (first?.status === 'success' && kvVideoUrl && isDirectBinaryCandidateUrl(kvVideoUrl, url)) {
        const downloaded = await tryDirectVideoDownload({
          directUrl: kvVideoUrl,
          platform,
          baseName,
          clipStartSec,
          clipEndSec
        })
        if (downloaded) {
          return { result: { ...downloaded, tierUsed: 'apify_youtube_kv' }, error: null }
        }
        lastError = new Error('Apify returned a YouTube video link, but downloading or trimming the file failed.')
      } else if (first?.error) {
        lastError = new Error(`Apify YouTube fallback failed: ${String(first.error).slice(0, 220)}`)
      } else {
        lastError = new Error('Apify YouTube fallback did not return a downloadable video URL.')
      }
      return { result: null, error: lastError }
    }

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
        const downloaded = await tryDirectVideoDownload({
          directUrl: kvVideoUrl,
          platform,
          baseName,
          clipStartSec,
          clipEndSec
        })
        if (downloaded) {
          return { result: { ...downloaded, tierUsed: 'apify_kv_video' }, error: null }
        }
      }
    }

    const { fetchSinglePostByUrl } = require('../services/aggregatorService')
    const item = await fetchSinglePostByUrl(url)
    if (!item) return { result: null, error: lastError }

    if (item.mediaType === 'video' && item.mediaUrl && isDirectBinaryCandidateUrl(item.mediaUrl, url)) {
      const downloaded = await tryDirectVideoDownload({
        directUrl: item.mediaUrl,
        platform,
        baseName,
        clipStartSec,
        clipEndSec
      })
      if (downloaded) {
        return { result: { ...downloaded, tierUsed: 'apify_cdn_fallback' }, error: null }
      }
    }

    if ((item.mediaType === 'image' || item.mediaType === 'carousel') && allowImageFallback) {
      const img = await downloadImageAsset({
        imageUrl: item.mediaUrl || item.thumbnailUrl,
        fallbackUrl: item.thumbnailUrl,
        platform,
        title
      })
      return { result: img, error: null }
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
    lastError = err
    console.warn(`[mediaDownloader] Apify fallback failed (${platform}): ${err.message}`)
  }

  return { result: null, error: lastError }
}

const downloadClip = async ({
  url,
  title = 'clip',
  directMediaUrl = '',
  thumbnailUrl = '',
  mediaType = '',
  preferImage = false,
  allowImageFallback = false,
  clipStartSec = null,
  clipEndSec = null
}) => {
  const normalizedType = String(mediaType || '').toLowerCase()
  const platform = detectMediaPlatform(url || directMediaUrl || thumbnailUrl)
  const allowApifyMediaFallback = isApifyMediaFallbackEnabled()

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
    if (isAllowedMediaUrl(url) && allowApifyMediaFallback && isApifyConfigured()) {
      const { result: apifyImg } = await tryApifyMediaFallback({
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

  // Enforce section-only downloading: never pull an entire long-form video
  const section = normalizeClipSection({
    startSec: clipStartSec,
    endSec: clipEndSec,
    defaultDurationSec: DEFAULT_REACTION_CLIP_SEC,
    maxDurationSec: MAX_REACTION_CLIP_SEC,
    enforceDefault: true
  })

  fs.mkdirSync(CLIPS_DIR, { recursive: true })
  const baseName = `${Date.now()}-${sanitizeBaseName(title)}-${section.sectionKey}s`

  // Tier 1: Direct CDN MP4 stream if already extracted, trimmed locally to [clipStartSec, clipEndSec]
  if (directMediaUrl && isDirectBinaryCandidateUrl(directMediaUrl, url)) {
    const directResult = await tryDirectVideoDownload({
      directUrl: directMediaUrl,
      platform,
      baseName,
      clipStartSec: section.clipStartSec,
      clipEndSec: section.clipEndSec
    })
    if (directResult) {
      return { ...directResult, sectionKey: section.sectionKey }
    }
  }

  // Tier 2: Hardened yt-dlp downloading ONLY the [clipStartSec, clipEndSec] section
  let ytDlpErr = null
  try {
    const ytRes = await runYtDlpDownload({
      url,
      baseName,
      platform,
      clipStartSec: section.clipStartSec,
      clipEndSec: section.clipEndSec
    })
    return { ...ytRes, sectionKey: section.sectionKey }
  } catch (err) {
    ytDlpErr = err
  }

  if (isNoVideoInPostError(ytDlpErr?.stderr || ytDlpErr?.message) && allowImageFallback && (directMediaUrl || thumbnailUrl)) {
    try {
      return await downloadImageAsset({
        imageUrl: isDirectBinaryCandidateUrl(directMediaUrl, url) ? directMediaUrl : thumbnailUrl,
        fallbackUrl: thumbnailUrl,
        platform,
        title
      })
    } catch {
      // continue
    }
  }

  // Tier 3: Apify media download fallback when yt-dlp is blocked on cloud datacenter IPs
  // (enabled automatically when APIFY_API_TOKEN is set unless ALLOW_APIFY_MEDIA_DOWNLOAD=false).
  let apifyErr = null
  if (allowApifyMediaFallback) {
    const { result: apifyFallback, error: fallbackError } = await tryApifyMediaFallback({
      url,
      platform,
      baseName,
      title,
      allowImageFallback,
      clipStartSec: section.clipStartSec,
      clipEndSec: section.clipEndSec
    })
    if (apifyFallback) {
      return {
        ...apifyFallback,
        clipStartSec: section.clipStartSec,
        clipEndSec: section.clipEndSec,
        sectionKey: section.sectionKey
      }
    }
    apifyErr = fallbackError
  }

  const primaryErrToFormat =
    apifyErr && /quota|auth|timed out|apify/i.test(String(apifyErr?.message || ''))
      ? apifyErr
      : ytDlpErr
  const friendlyMessage = formatDownloadError(primaryErrToFormat, platform)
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
  ensureYtDlpRunner,
  ensureYtDlpBinary,
  getMediaToolsStatus,
  downloadClip,
  downloadImageAsset,
  deleteLocalClipFile
}
