const { upsertApifyRunUsage } = require('../services/usageTrackerService')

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

  const lowerDetail = String(detail || '').toLowerCase()
  if (
    res.status === 402 ||
    (res.status === 403 && (lowerDetail.includes('monthly usage') || lowerDetail.includes('hard limit') || lowerDetail.includes('exceeded')))
  ) {
    return createApifyError(
      `Apify monthly usage limit reached (${res.status}).${detail ? ` ${detail}` : ''}`,
      'APIFY_QUOTA_EXCEEDED',
      402
    )
  }

  if (res.status === 401 || res.status === 403) {
    return createApifyError(
      `Apify auth failed (${res.status}). Check APIFY_API_TOKEN.${detail ? ` ${detail}` : ''}`,
      'APIFY_AUTH_FAILED',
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

const fetchRunDetails = async (token, runId, waitSecs = 0) => {
  if (!token || !runId) return null
  const qs = waitSecs > 0 ? `?waitForFinish=${Math.min(60, Math.round(waitSecs))}` : ''
  try {
    const res = await fetch(`${APIFY_BASE_URL}/actor-runs/${encodeURIComponent(runId)}${qs}`, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`
      },
      signal: AbortSignal.timeout((waitSecs + 8) * 1000)
    })
    if (!res.ok) return null
    const body = await res.json()
    return body?.data || null
  } catch {
    return null
  }
}

const abortRunSafe = async (token, runId) => {
  if (!token || !runId) return null
  try {
    const res = await fetch(`${APIFY_BASE_URL}/actor-runs/${encodeURIComponent(runId)}/abort`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`
      },
      signal: AbortSignal.timeout(6000)
    })
    if (!res.ok) return null
    const body = await res.json()
    return body?.data || null
  } catch {
    return null
  }
}

/**
 * Fetches items from an existing Apify dataset ID.
 * Note: Does NOT double-record per-run cost since runActorSync meters the exact ActorRun usageTotalUsd.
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

  const params = new URLSearchParams({ clean: 'true' })
  if (options.limit) params.set('limit', String(options.limit))
  if (options.offset) params.set('offset', String(options.offset))

  const url = `${APIFY_BASE_URL}/datasets/${encodeURIComponent(datasetId)}/items?${params.toString()}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Number(options.timeoutMs) || 15000)

  try {
    const res = await fetch(url, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`
      },
      signal: controller.signal
    })
    if (!res.ok) {
      throw await parseHttpError(res, `dataset:${datasetId}`)
    }
    const data = await res.json()
    return Array.isArray(data) ? data : []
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
 * Schedules a non-blocking follow-up fetch 3.5s after run completion in case Apify
 * finalized usageTotalUsd asynchronously right after container exit.
 */
const scheduleFinalizedRunCostRefresh = (token, runId, actorId, itemCount) => {
  if (!token || !runId) return
  const timer = setTimeout(async () => {
    const refreshed = await fetchRunDetails(token, runId, 0)
    if (refreshed && typeof refreshed.usageTotalUsd === 'number') {
      upsertApifyRunUsage({
        apifyRunId: refreshed.id,
        actorId,
        runStatus: refreshed.status || 'SUCCEEDED',
        usageTotalUsd: refreshed.usageTotalUsd,
        itemCount,
        startedAt: refreshed.startedAt,
        chargedEventCounts: refreshed.chargedEventCounts
      })
    }
  }, 3500)
  if (typeof timer.unref === 'function') timer.unref()
}

/**
 * Runs an Apify Actor synchronously via `POST /v2/acts/:actorId/runs?timeout=...&waitForFinish=...`,
 * records exact `usageTotalUsd` on EVERY outcome (SUCCEEDED, TIMED-OUT, FAILED, ABORTED),
 * aborts runaway containers on client timeout, and returns dataset items.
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

  const maxAllowedWaitSecs = Number(options.actorTimeoutSecs) > 0 ? 95 : 42
  const timeoutSecs = Math.min(maxAllowedWaitSecs, Math.max(10, Number(options.timeoutSecs) || 35))
  const actorTimeoutSecs = Math.max(timeoutSecs, Number(options.actorTimeoutSecs) || timeoutSecs)
  const initialWaitSecs = Math.min(60, timeoutSecs)
  const remainingWaitSecs = Math.max(4, timeoutSecs - initialWaitSecs)
  const timeoutMs = Number(options.timeoutMs) || (timeoutSecs + 10) * 1000
  const maxItems = Number(options.maxItems) || 0
  const envMaxRunUsd = Number(process.env.APIFY_MAX_RUN_USD) || 0
  const maxTotalChargeUsd = Number(options.maxTotalChargeUsd) || envMaxRunUsd || 0

  const params = new URLSearchParams({
    timeout: String(actorTimeoutSecs),
    waitForFinish: String(initialWaitSecs)
  })
  if (options.memoryMbytes) {
    params.set('memory', String(options.memoryMbytes))
  }
  if (maxTotalChargeUsd > 0) {
    params.set('maxTotalChargeUsd', String(maxTotalChargeUsd))
  }

  const url = `${APIFY_BASE_URL}/acts/${encodeURIComponent(cleanActor)}/runs?${params.toString()}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  let run = null

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify(input || {}),
      signal: controller.signal
    })

    if (!res.ok) {
      throw await parseHttpError(res, actorId)
    }

    const body = await res.json()
    run = body?.data || null
    if (!run?.id) {
      throw createApifyError(`Apify actor ${actorId} did not return a valid run ID`, 'APIFY_HTTP_ERROR', 502)
    }

    // If container is still transitioning out of RUNNING/TIMING-OUT, wait up to remainingWaitSecs then abort if needed
    if (run.status === 'RUNNING' || run.status === 'READY' || run.status === 'TIMING-OUT') {
      const settled = await fetchRunDetails(token, run.id, remainingWaitSecs)
      if (settled) run = settled
      if (run.status === 'RUNNING' || run.status === 'READY') {
        const aborted = await abortRunSafe(token, run.id)
        if (aborted) run = aborted
      }
    }

    // Fetch dataset items whenever a defaultDatasetId exists (recovers partial items scraped before a soft timeout!)
    let items = []
    if (run.defaultDatasetId && (run.status === 'SUCCEEDED' || run.status === 'TIMED-OUT')) {
      items = await fetchDatasetItems(run.defaultDatasetId, {
        limit: maxItems > 0 ? maxItems : undefined,
        timeoutMs: 12000
      }).catch(() => [])
    }

    // Record exact billed USD for this run regardless of SUCCEEDED / TIMED-OUT / FAILED / ABORTED
    const exactUsd = typeof run.usageTotalUsd === 'number' ? run.usageTotalUsd : null
    upsertApifyRunUsage({
      apifyRunId: run.id,
      actorId,
      runStatus: run.status || 'UNKNOWN',
      usageTotalUsd: exactUsd,
      itemCount: items.length,
      startedAt: run.startedAt,
      chargedEventCounts: run.chargedEventCounts
    })

    if (exactUsd === null || exactUsd === 0) {
      scheduleFinalizedRunCostRefresh(token, run.id, actorId, items.length)
    }

    if (run.status === 'FAILED' || run.status === 'ABORTED') {
      throw createApifyError(
        `Apify actor ${actorId} ended with status ${run.status}${run.statusMessage ? `: ${run.statusMessage}` : ''}`,
        'APIFY_RUN_FAILED',
        502
      )
    }

    if (run.status === 'TIMED-OUT' && items.length === 0) {
      throw createApifyError(
        `Apify actor ${actorId} timed out after ${timeoutSecs}s with 0 items.`,
        'APIFY_TIMEOUT',
        408
      )
    }

    return items
  } catch (err) {
    if (err.name === 'AbortError') {
      if (run?.id) {
        abortRunSafe(token, run.id).then(() => {
          scheduleFinalizedRunCostRefresh(token, run.id, actorId, 0)
        })
      }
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
    const res = await fetch(`${APIFY_BASE_URL}/users/me`, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`
      }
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
      plan: body?.data?.plan?.id || '',
      actors
    }
  } catch (err) {
    return { configured: true, ok: false, error: err.message, actors }
  }
}

module.exports = {
  APIFY_BASE_URL,
  DEFAULT_ACTORS,
  resolveApifyTokenInfo,
  getApifyToken,
  isApifyConfigured,
  getActorId,
  runActorSync,
  fetchDatasetItems,
  getApifyStatus
}
