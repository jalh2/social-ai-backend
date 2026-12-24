const { execFile } = require('child_process')
const { promisify } = require('util')
const fs = require('fs')
const os = require('os')
const path = require('path')

const execFileAsync = promisify(execFile)

const DEFAULT_REACTION_CLIP_SEC = 30
const MAX_REACTION_CLIP_SEC = 180
const MAX_AI_CLIP_SEC = 45

/**
 * Parses numeric seconds (`75`, `75.5`) or `"MM:SS"` / `"HH:MM:SS"` strings into seconds.
 * Returns `null` when empty or invalid.
 */
const parseTimestampToSec = (val) => {
  if (val === null || val === undefined || val === '') return null
  if (typeof val === 'number') {
    return Number.isFinite(val) && val >= 0 ? Number(val.toFixed(2)) : null
  }
  const str = String(val).trim()
  if (!str) return null
  if (/^\d+(\.\d+)?$/.test(str)) {
    return Number(Number(str).toFixed(2))
  }
  const parts = str.split(':').map(Number)
  if (parts.some(n => Number.isNaN(n) || n < 0)) return null
  if (parts.length === 3) {
    return Number((parts[0] * 3600 + parts[1] * 60 + parts[2]).toFixed(2))
  }
  if (parts.length === 2) {
    return Number((parts[0] * 60 + parts[1]).toFixed(2))
  }
  return null
}

/**
 * Formats seconds as `"MM:SS"` (or `"HH:MM:SS"` if >= 1 hour).
 */
const formatSecToTimestamp = (sec) => {
  const n = Math.max(0, Math.floor(Number(sec) || 0))
  const hrs = Math.floor(n / 3600)
  const mins = Math.floor((n % 3600) / 60)
  const secs = n % 60
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

/**
 * Normalizes a `[startSec, endSec]` reaction clip section.
 * When `enforceDefault` is true, always produces a bounded `[clipStartSec, clipEndSec]`
 * window so neither yt-dlp nor the AI ever ingests an entire long-form video.
 */
const normalizeClipSection = ({
  startSec,
  endSec,
  durationSec = 0,
  defaultDurationSec = DEFAULT_REACTION_CLIP_SEC,
  maxDurationSec = MAX_REACTION_CLIP_SEC,
  enforceDefault = false
} = {}) => {
  const parsedStart = parseTimestampToSec(startSec)
  const parsedEnd = parseTimestampToSec(endSec)
  const totalDur = Number(durationSec) > 0 ? Number(durationSec) : 0

  if (parsedStart === null && parsedEnd === null && !enforceDefault) {
    return {
      clipStartSec: null,
      clipEndSec: null,
      sectionKey: 'full',
      hasSection: false
    }
  }

  let s = parsedStart !== null ? Math.max(0, parsedStart) : 0
  if (totalDur > 0 && s >= totalDur) {
    s = Math.max(0, totalDur - Math.min(defaultDurationSec, totalDur))
  }

  let e = parsedEnd !== null ? parsedEnd : s + defaultDurationSec
  if (e <= s) {
    e = s + defaultDurationSec
  }
  if (e - s > maxDurationSec) {
    e = s + maxDurationSec
  }
  if (totalDur > 0 && e > totalDur && totalDur > s) {
    e = totalDur
  }

  const cleanStart = Number(s.toFixed(2))
  const cleanEnd = Number(Math.max(cleanStart + 1, e).toFixed(2))

  return {
    clipStartSec: cleanStart,
    clipEndSec: cleanEnd,
    sectionKey: `${Math.floor(cleanStart)}-${Math.ceil(cleanEnd)}`,
    hasSection: true
  }
}

/**
 * Formats YouTube transcript segments (`{ text, offset, duration }`) with `[MM:SS]` markers,
 * optionally filtering strictly to `[clipStartSec, clipEndSec]` so the AI only receives
 * the required reaction section.
 */
const formatTranscriptSegmentsWithTimestamps = (
  segments = [],
  { clipStartSec = null, clipEndSec = null, maxChars = 12000 } = {}
) => {
  if (!Array.isArray(segments) || segments.length === 0) return ''

  const hasRange =
    typeof clipStartSec === 'number' &&
    typeof clipEndSec === 'number' &&
    clipEndSec > clipStartSec

  const filtered = hasRange
    ? segments.filter(seg => {
        const segStart = Number(seg?.offset) || 0
        const segDur = Math.max(0.5, Number(seg?.duration) || 2)
        const segEnd = segStart + segDur
        return segEnd >= Math.max(0, clipStartSec - 1) && segStart <= clipEndSec + 1
      })
    : segments

  // Build timestamped entries first
  const entries = []
  let lastMarkerSec = -999
  for (const seg of filtered) {
    const cleanText = String(seg?.text || '').replace(/\s+/g, ' ').trim()
    if (!cleanText) continue
    const segStart = Math.max(0, Number(seg?.offset) || 0)
    const needsMarker = segStart - lastMarkerSec >= 8 || entries.length === 0
    if (needsMarker) lastMarkerSec = segStart
    entries.push({
      sec: segStart,
      text: needsMarker ? `[${formatSecToTimestamp(segStart)}] ${cleanText}` : cleanText
    })
  }

  const fullJoined = entries.map(e => e.text).join(' ').trim()
  if (fullJoined.length <= maxChars) return fullJoined

  // For long videos, sample evenly across the entire timeline so the AI can locate peak
  // moments anywhere in the video (not just the opening few minutes).
  const numWindows = 10
  const perWindowBudget = Math.max(40, Math.floor((maxChars - numWindows * 6) / numWindows))
  const windowSize = Math.max(1, Math.floor(entries.length / numWindows))
  const sampledParts = []

  for (let w = 0; w < numWindows; w += 1) {
    const startIdx = Math.min(entries.length - 1, w * windowSize)
    let buf = ''
    for (let i = startIdx; i < entries.length && i < startIdx + windowSize; i += 1) {
      const piece = entries[i].text
      const stamped = (buf === '' && !piece.startsWith('['))
        ? `[${formatSecToTimestamp(entries[i].sec)}] ${piece}`
        : piece
      if (buf.length + stamped.length + 1 > perWindowBudget) break
      buf = buf ? `${buf} ${stamped}` : stamped
    }
    if (buf) sampledParts.push(buf)
  }

  return sampledParts.join(' ... ').slice(0, maxChars).trim()
}

/**
 * Filters an existing timestamped transcript (`"[00:00] ... [01:12] ..."`) strictly
 * to the `[clipStartSec, clipEndSec]` window so the AI never receives unrelated parts
 * of a long video.
 */
const filterTranscriptTextBySection = (transcript = '', clipStartSec = null, clipEndSec = null, maxChars = 3500) => {
  const raw = String(transcript || '').trim()
  if (!raw) return ''

  const hasRange =
    typeof clipStartSec === 'number' &&
    typeof clipEndSec === 'number' &&
    clipEndSec > clipStartSec

  if (!hasRange) {
    return raw.slice(0, maxChars)
  }

  // Match `[MM:SS]` or `[HH:MM:SS]` blocks
  const tokenRegex = /\[(\d{1,2}:\d{2}(?::\d{2})?)\]\s*([^\[]*)/g
  const blocks = []
  let match
  while ((match = tokenRegex.exec(raw)) !== null) {
    const tsSec = parseTimestampToSec(match[1])
    if (tsSec !== null) {
      blocks.push({
        sec: tsSec,
        marker: match[1],
        text: String(match[2] || '').replace(/\s+/g, ' ').trim()
      })
    }
  }

  if (blocks.length === 0) {
    // Untimestamped caption/transcript: cap tightly to approximate window size
    const approxChars = Math.min(maxChars, Math.max(600, Math.round((clipEndSec - clipStartSec) * 28)))
    return raw.slice(0, approxChars)
  }

  const inWindow = blocks.filter((b, idx) => {
    const nextMarkerSec = idx + 1 < blocks.length ? blocks[idx + 1].sec : b.sec + 8
    const estimatedEndSec = Math.min(nextMarkerSec, b.sec + 10)
    return estimatedEndSec >= Math.max(0, clipStartSec - 1) && b.sec <= clipEndSec + 1
  })

  if (inWindow.length === 0) {
    return ''
  }

  return inWindow
    .map(b => `[${b.marker}] ${b.text}`)
    .join(' ')
    .trim()
    .slice(0, maxChars)
}

/**
 * Ensures Gemini multimodal video analysis ONLY receives the required clip section
 * (capped at `maxAiSec`, default 45s). If `inputPath` is not already trimmed to the
 * target range, uses FFmpeg to extract just `[startSec, endSec]` into a small temp MP4.
 */
const extractTrimmedVideoForAi = async ({
  inputPath,
  clipStartSec = null,
  clipEndSec = null,
  alreadyTrimmed = false,
  ffmpegBin = '',
  maxAiSec = MAX_AI_CLIP_SEC
} = {}) => {
  if (!inputPath || !fs.existsSync(inputPath)) return null

  const normalized = normalizeClipSection({
    startSec: clipStartSec,
    endSec: clipEndSec,
    defaultDurationSec: DEFAULT_REACTION_CLIP_SEC,
    maxDurationSec: maxAiSec,
    enforceDefault: true
  })

  // If the file on disk is already trimmed to this exact section (and <= 14 MB), use it directly
  if (alreadyTrimmed) {
    try {
      const st = fs.statSync(inputPath)
      if (st.isFile() && st.size > 0 && st.size <= 14 * 1024 * 1024) {
        return {
          filePath: inputPath,
          isTemp: false,
          clipStartSec: normalized.clipStartSec,
          clipEndSec: normalized.clipEndSec
        }
      }
    } catch {
      return null
    }
  }

  // Never send an untrimmed full video to AI; trim strictly to [clipStartSec, clipEndSec] via FFmpeg
  if (!ffmpegBin || !fs.existsSync(ffmpegBin)) {
    return null
  }

  const tempPath = path.join(
    os.tmpdir(),
    `social-ai-section-${process.pid}-${Date.now()}-${normalized.sectionKey}.mp4`
  )

  try {
    await execFileAsync(
      ffmpegBin,
      [
        '-y',
        '-ss', String(normalized.clipStartSec),
        '-to', String(normalized.clipEndSec),
        '-i', inputPath,
        '-vf', "scale='min(854,iw)':-2",
        '-c:v', 'libx264',
        '-preset', 'ultrafast',
        '-crf', '28',
        '-c:a', 'aac',
        '-b:a', '96k',
        '-movflags', '+faststart',
        tempPath
      ],
      { timeout: 60000, maxBuffer: 6 * 1024 * 1024 }
    )

    if (!fs.existsSync(tempPath)) return null
    const st = fs.statSync(tempPath)
    if (!st.isFile() || st.size <= 0 || st.size > 14 * 1024 * 1024) {
      try { fs.unlinkSync(tempPath) } catch {}
      return null
    }

    return {
      filePath: tempPath,
      isTemp: true,
      clipStartSec: normalized.clipStartSec,
      clipEndSec: normalized.clipEndSec
    }
  } catch {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath)
    } catch {}
    return null
  }
}

module.exports = {
  DEFAULT_REACTION_CLIP_SEC,
  MAX_REACTION_CLIP_SEC,
  MAX_AI_CLIP_SEC,
  parseTimestampToSec,
  formatSecToTimestamp,
  normalizeClipSection,
  formatTranscriptSegmentsWithTimestamps,
  filterTranscriptTextBySection,
  extractTrimmedVideoForAi
}
