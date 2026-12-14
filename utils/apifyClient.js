const { recordApifyUsage } = require('../services/usageTrackerService')

const APIFY_BASE_URL = 'https://api.apify.com/v2'

const DEFAULT_ACTORS = {
  instagram: 'apify/instagram-scraper',
  tiktok: 'clockworks/tiktok-scraper',
  x: 'apidojo/tweet-scraper',
  youtube: 'streamers/youtube-scraper',
  facebook: 'apify/facebook-posts-scraper'
}

const ENV_ACTOR_KEYS = {
  instagram: 'APIFY_IG_ACTOR',
  tiktok: 'APIFY_TIKTOK_ACTOR',
  x: 'APIFY_X_ACTOR',
  youtube: 'APIFY_YOUTUBE_ACTOR',
  facebook: 'APIFY_FB_ACTOR'
}

const ACCEPTED_APIFY_TOKEN_KEYS = new Set([
  'APIFY_API_TOKEN',
  'APIFY_TOKEN',
  'APIFY_API_KEY'
])

const cleanEnvTokenValue = (val = '') =>
  String(val || '')
    .trim()
    .replace(/^['"]+|['"]+$/g, '')
    .trim()

const resolveApifyTokenInfo = () => {
  for (const key of ACCEPTED_APIFY_TOKEN_KEYS) {
    const direct = cleanEnvTokenValue(process.env[key])
    if (direct) return { token: direct, envKey: key }
  }
  // Defend against accidental leading/trailing whitespace pasted into Render/hosting KEY fields
  for (const [rawKey, rawVal] of Object.entries(process.env)) {
    const normalizedKey = String(rawKey || '').trim().toUpperCase()
    if (ACCEPTED_APIFY_TOKEN_KEYS.has(normalizedKey)) {
      const cleaned = cleanEnvTokenValue(rawVal)
      if (cleaned) return { token: cleaned, envKey: rawKey }
    }
  }
  return { token: '', envKey: '' }
}

const getApifyToken = () => resolveApifyTokenInfo().token

const isApifyConfigured = () => Boolean(getApifyToken())

const getActorId = (platform) => {
  const key = String(platform || '').toLowerCase()
  const envKey = ENV_ACTOR_KEYS[key]
  const fromEnv = envKey ? String(process.env[envKey] || '').trim() : ''
  return fromEnv || DEFAULT_ACTORS[key] || ''
}

const formatActorPath = (actorId) => String(actorId || '').trim().replace('/', '~')

const createApifyError = (message, code = 'APIFY_ERROR', status = 0) => {
  const err = new Error(message)
  err.code = code
  err.status = status
  return err
}

const parseHttpError = async (res, actorId) => {
  let detail = ''
  try {
    const body = await res.json()
    detail = body?.error?.message || body?.message || ''
  } catch {
    try {
      detail = (await res.text()).slice(0, 200)
    } catch {
      detail = ''
    }
  }

  if (res.status === 401 || res.status === 403) {
    return createApifyError(
      `Apify auth failed (${res.status}). Check APIFY_API_TOKEN.${detail ? ` ${detail}` : ''}`,
      'APIFY_AUTH_FAILED',
      res.status
    )
  }
  if (res.status === 402) {
    return createApifyError(
      `Apify credits/usage limit reached (402).${detail ? ` ${detail}` : ''}`,
      'APIFY_QUOTA_EXCEEDED',
      res.status
    )
  }
  if (res.status === 429) {
    return createApifyError(
      `Apify rate limit hit (429) for ${actorId}.${detail ? ` ${detail}` : ''}`,
      'APIFY_RATE_LIMITED',
      res.status
    )
  }
  if (res.status === 408) {
    return createApifyError(
      `Apify actor ${actorId} timed out (408).`,
      'APIFY_TIMEOUT',
      res.status
    )
  }
  return createApifyError(
    `Apify actor ${actorId} failed (${res.status})${detail ? `: ${detail}` : ''}`,
    'APIFY_HTTP_ERROR',
    res.status
  )
}

/**
 * Runs an Apify Actor synchronously and returns its dataset items as a JSON array.
 * Uses Apify REST API v2: POST /v2/acts/:actorId/run-sync-get-dataset-items
 */
const runActorSync = async (actorId, input = {}, options = {}) => {
  const token = getApifyToken()
  if (!token) {
    throw createApifyError(
      'APIFY_API_TOKEN is not set in backend/.env',
      'APIFY_NOT_CONFIGURED',
      0
    )
  }

  const cleanActor = formatActorPath(actorId)
  if (!cleanActor) {
    throw createApifyError('Apify actorId is required', 'APIFY_INVALID_ACTOR', 0)
  }

  const timeoutSecs = Math.min(42, Math.max(10, Number(options.timeoutSecs) || 35))
  const timeoutMs = Number(options.timeoutMs) || (timeoutSecs + 5) * 1000
  const maxItems = Number(options.maxItems) || 0

  const params = new URLSearchParams({
    token,
    timeout: String(timeoutSecs),
    clean: 'true'
  })
  if (maxItems > 0) {
    params.set('limit', String(maxItems))
  }
  if (options.memoryMbytes) {
    params.set('memory', String(options.memoryMbytes))
  }

  const url = `${APIFY_BASE_URL}/acts/${encodeURIComponent(cleanActor)}/run-sync-get-dataset-items?${params.toString()}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify(input || {}),
      signal: controller.signal
    })

    if (!res.ok) {
      throw await parseHttpError(res, actorId)
    }

    const data = await res.json()
    const items = Array.isArray(data) ? data : []
    recordApifyUsage({
      actorId: `dataset:${datasetId}`,
      itemCount: items.length
    })
    return items
  } catch (err) {
    if (err.name === 'AbortError') {
      throw createApifyError(
        `Apify actor ${actorId} timed out after ${Math.round(timeoutMs / 1000)}s`,
        'APIFY_TIMEOUT',
        408
      )
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Fetches items from an existing Apify dataset ID.
 */
const fetchDatasetItems = async (datasetId, options = {}) => {
  const token = getApifyToken()
  if (!token) {
    throw createApifyError(
      'APIFY_API_TOKEN is not set in backend/.env',
      'APIFY_NOT_CONFIGURED',
      0
    )
  }
  if (!datasetId) return []

  const params = new URLSearchParams({ token, clean: 'true' })
  if (options.limit) params.set('limit', String(options.limit))
  if (options.offset) params.set('offset', String(options.offset))

  const url = `${APIFY_BASE_URL}/datasets/${encodeURIComponent(datasetId)}/items?${params.toString()}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Number(options.timeoutMs) || 15000)

  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: controller.signal
    })
    if (!res.ok) {
      throw await parseHttpError(res, `dataset:${datasetId}`)
    }
    const data = await res.json()
    const items = Array.isArray(data) ? data : []
    recordApifyUsage({
      actorId: `dataset:${datasetId}`,
      itemCount: items.length
    })
    return items
  } catch (err) {
    if (err.name === 'AbortError') {
      throw createApifyError('Apify dataset fetch timed out', 'APIFY_TIMEOUT', 408)
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Dry-run or live token check for diagnostics and health badges.
 */
const getApifyStatus = async ({ live = false } = {}) => {
  const token = getApifyToken()
  const actors = {
    instagram: getActorId('instagram'),
    tiktok: getActorId('tiktok'),
    x: getActorId('x'),
    youtube: getActorId('youtube'),
    facebook: getActorId('facebook')
  }

  if (!token) {
    return {
      configured: false,
      ok: false,
      note: 'Set APIFY_API_TOKEN in backend/.env to enable Apify social crawling.',
      actors
    }
  }

  if (!live) {
    return { configured: true, ok: true, note: 'Apify token configured.', actors }
  }

  try {
    const res = await fetch(`${APIFY_BASE_URL}/users/me?token=${encodeURIComponent(token)}`, {
      headers: { Accept: 'application/json' }
    })
    if (!res.ok) {
      const err = await parseHttpError(res, 'users/me')
      return { configured: true, ok: false, error: err.message, actors }
    }
    const body = await res.json()
    return {
      configured: true,
      ok: true,
      username: body?.data?.username || '',
      actors
    }
  } catch (err) {
    return { configured: true, ok: false, error: err.message, actors }
  }
}

module.exports = {
  DEFAULT_ACTORS,
  resolveApifyTokenInfo,
  isApifyConfigured,
  getActorId,
  runActorSync,
  fetchDatasetItems,
  getApifyStatus
}
