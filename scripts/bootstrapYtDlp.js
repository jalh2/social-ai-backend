/**
 * Build-time postinstall hook (runs automatically during `npm install` on Render / VPS / local).
 * Pre-downloads the lightweight yt-dlp release into `backend/.bin/` so cold container starts
 * have a verified, up-to-date yt-dlp binary ready immediately at boot.
 * Never fails `npm install` if GitHub is temporarily unreachable during offline builds.
 */
const { ensureYtDlpBinary } = require('../adapters/mediaDownloader')

;(async () => {
  if (process.env.SKIP_YTDLP_BOOTSTRAP === '1') return
  try {
    const resolved = await ensureYtDlpBinary()
    console.log(`[postinstall] yt-dlp ready: ${resolved}`)
  } catch (err) {
    console.warn(`[postinstall] yt-dlp build-time bootstrap skipped (will retry at runtime): ${err.message}`)
  }
})()
