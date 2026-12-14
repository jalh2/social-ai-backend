const net = require('net')

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9'
}

const RESERVED_PATHS = {
  x: new Set([
    'home', 'explore', 'search', 'intent', 'i', 'hashtag', 'settings',
    'notifications', 'messages', 'compose', 'share', 'tos', 'privacy',
    'login', 'signup', 'about', 'jobs', 'status'
  ]),
  instagram: new Set([
    'p', 'reel', 'reels', 'stories', 'explore', 'accounts', 'direct',
    'tv', 'about', 'legal', 'developer', 'challenge', 'session', 'ar'
  ]),
  tiktok: new Set([
    'tag', 'music', 'discover', 'foryou', 'following', 'explore', 'live',
    'search', 'upload', 't', 'v', 'about', 'legal', 'business', 'embed'
  ]),
  facebook: new Set([
    'sharer', 'sharer.php', 'share', 'share.php', 'groups', 'events',
    'watch', 'marketplace', 'gaming', 'login', 'help', 'policies',
    'privacy', 'hashtag', 'reel', 'reels', 'stories', 'photo', 'photo.php',
    'permalink.php', 'dialog', 'plugins', 'tr', 'ads', 'pages'
  ]),
  youtube: new Set([
    'watch', 'shorts', 'playlist', 'feed', 'results', 'gaming', 'music',
    'premium', 'kids', 'tv', 'about', 'howyoutubeworks', 't', 'account',
    'reporthistory', 'logout', 'signin', ' hashtag', 'hashtag', 'live'
  ])
}

const FILE_EXTENSION_SUFFIX = /\.(php|js|mjs|cjs|css|html?|json|xml|rss|png|jpe?g|gif|svg|ico|webp|avif|mp4|mov|txt|pdf)$/i

const TRACKING_PARAMS = new Set([
  'igsh', 'igshid', 'si', 's', 't', 'fbclid', 'gclid', 'feature', 'pp',
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'ref_src', 'ref_url', 'sender_device', 'is_from_webapp'
])

const isPrivateOrLocalHost = (hostname = '') => {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) return true
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '0.0.0.0'
  ) {
    return true
  }

  const ipVersion = net.isIP(host)
  if (ipVersion === 4) {
    const parts = host.split('.').map(Number)
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true
    if (parts[0] === 169 && parts[1] === 254) return true
    if (parts[0] === 192 && parts[1] === 168) return true
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true
    if (parts[0] >= 224) return true
  } else if (ipVersion === 6) {
    if (host === '::1' || host === '::' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
      return true
    }
  }
  return false
}

const cleanDomain = (value = '') => {
  const raw = String(value || '').trim()
  if (!raw) return ''
  let host = raw
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .split(/[/?#]/)[0]
    .trim()
    .toLowerCase()

  if (!host || !host.includes('.') || /\s/.test(host) || isPrivateOrLocalHost(host)) {
    return ''
  }
  return host
}

/**
 * Canonicalizes a social post URL for reliable cache lookup and deduplication.
 */
const normalizeMediaSourceUrl = (rawUrl = '') => {
  const trimmed = String(rawUrl || '').trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    parsed.protocol = 'https:'

    let host = parsed.hostname.toLowerCase().replace(/^www\./, '')
    if (host === 'twitter.com' || host === 'mobile.twitter.com') host = 'x.com'
    if (host === 'instagr.am') host = 'instagram.com'
    if (host === 'fb.com' || host === 'm.facebook.com') host = 'facebook.com'
    if (host === 'm.youtube.com') host = 'youtube.com'

    if (host === 'youtu.be') {
      const id = parsed.pathname.replace(/^\/+/, '').split('/')[0]
      if (id) {
        return `https://www.youtube.com/watch?v=${id}`
      }
    }

    parsed.hostname = ['instagram.com', 'youtube.com', 'tiktok.com', 'facebook.com'].includes(host)
      ? `www.${host}`
      : host

    for (const key of [...parsed.searchParams.keys()]) {
      if (TRACKING_PARAMS.has(key.toLowerCase()) || key.toLowerCase().startsWith('utm_')) {
        parsed.searchParams.delete(key)
      }
    }

    parsed.hash = ''
    let finalStr = parsed.toString()
    if (parsed.pathname !== '/' && finalStr.endsWith('/')) {
      finalStr = finalStr.replace(/\/+$/, '')
    }
    return finalStr
  } catch {
    return trimmed.replace(/\/+$/, '')
  }
}

/**
 * Strips full URLs, @ prefixes, query parameters, and reserved non-profile paths.
 */
const extractRawHandleCandidate = (platform, rawValue = '') => {
  let val = String(rawValue || '').trim()
  if (!val) return ''

  const plat = String(platform || '').toLowerCase()

  if (/^https?:\/\//i.test(val) || /^(www\.)?(x\.com|twitter\.com|instagram\.com|instagr\.am|tiktok\.com|facebook\.com|fb\.com|youtube\.com)\//i.test(val)) {
    try {
      const withProto = /^https?:\/\//i.test(val) ? val : `https://${val}`
      const parsed = new URL(withProto)
      const segments = parsed.pathname.split('/').map(s => s.trim()).filter(Boolean)

      if (plat === 'facebook' && segments[0]?.toLowerCase() === 'profile.php') {
        const id = parsed.searchParams.get('id')
        return id && /^\d{5,25}$/.test(id) ? id : ''
      }

      if (plat === 'youtube') {
        if (!segments.length) return ''
        const first = segments[0]
        if (first.startsWith('@')) return first.slice(1)
        if (first.toLowerCase() === 'channel' && segments[1]) return segments[1]
        if ((first.toLowerCase() === 'c' || first.toLowerCase() === 'user') && segments[1]) {
          return `${first.toLowerCase()}/${segments[1]}`
        }
        if (RESERVED_PATHS.youtube.has(first.toLowerCase())) return ''
        return first
      }

      const first = segments[0] || ''
      if (!first) return ''
      const stripped = first.replace(/^@+/, '')
      if (RESERVED_PATHS[plat]?.has(stripped.toLowerCase())) return ''
      return stripped
    } catch {
      // fall through to string cleanup
    }
  }

  val = val.split(/[?#]/)[0].trim()

  if (plat === 'youtube') {
    val = val.replace(/\/(videos|shorts|streams|featured|community|playlists)\/?$/i, '').trim()
    if (/^(channel)\/UC[A-Za-z0-9_-]{22}$/i.test(val)) {
      return val.split('/')[1]
    }
    if (/^(c|user)\/[A-Za-z0-9._-]+$/i.test(val)) {
      return val
    }
    val = val.replace(/^@+/, '').replace(/\/+$/, '').trim()
    if (RESERVED_PATHS.youtube.has(val.toLowerCase())) return ''
    return val
  }

  val = val.replace(/^@+/, '').split('/')[0].trim()
  if (RESERVED_PATHS[plat]?.has(val.toLowerCase())) return ''
  return val
}

/**
 * Validates platform-specific username rules.
 * Returns { valid, clean, needsResolution, reason }
 */
const validateHandleSyntax = (platform, rawValue = '') => {
  const plat = String(platform || '').toLowerCase()
  const clean = extractRawHandleCandidate(plat, rawValue)

  if (!clean) {
    return { valid: false, clean: '', needsResolution: false, reason: 'Empty handle' }
  }

  if (['none', 'null', 'undefined', 'n/a', 'na', 'unknown', 'tbd'].includes(clean.toLowerCase())) {
    return { valid: false, clean: '', needsResolution: false, reason: 'Placeholder value' }
  }

  if (FILE_EXTENSION_SUFFIX.test(clean)) {
    return { valid: false, clean: '', needsResolution: false, reason: 'Asset filename rather than social handle' }
  }

  if (plat === 'x') {
    if (!/^[A-Za-z0-9_]{1,15}$/.test(clean)) {
      return {
        valid: false,
        clean: '',
        needsResolution: false,
        reason: clean.length > 15
          ? `X handle "${clean}" exceeds X's 15-character limit`
          : `X handle "${clean}" contains invalid characters`
      }
    }
    return { valid: true, clean, needsResolution: false, reason: '' }
  }

  if (plat === 'instagram') {
    if (!/^[A-Za-z0-9._]{1,30}$/.test(clean) || clean.endsWith('.') || clean.includes('..')) {
      return {
        valid: false,
        clean: '',
        needsResolution: false,
        reason: `Instagram handle "${clean}" is syntactically invalid`
      }
    }
    return { valid: true, clean, needsResolution: false, reason: '' }
  }

  if (plat === 'tiktok') {
    if (!/^[A-Za-z0-9._]{2,24}$/.test(clean) || clean.endsWith('.')) {
      return {
        valid: false,
        clean: '',
        needsResolution: false,
        reason: `TikTok handle "${clean}" is syntactically invalid`
      }
    }
    return { valid: true, clean, needsResolution: false, reason: '' }
  }

  if (plat === 'facebook') {
    if (!/^[A-Za-z0-9.\-_]{2,80}$/.test(clean)) {
      return {
        valid: false,
        clean: '',
        needsResolution: false,
        reason: `Facebook page slug "${clean}" is syntactically invalid`
      }
    }
    return { valid: true, clean, needsResolution: false, reason: '' }
  }

  if (plat === 'youtube') {
    if (/^UC[A-Za-z0-9_-]{22}$/.test(clean)) {
      return { valid: true, clean, needsResolution: false, reason: '' }
    }
    if (/^(c|user)\/[A-Za-z0-9._-]{2,60}$/i.test(clean)) {
      return { valid: true, clean, needsResolution: false, reason: '' }
    }
    if (/^[A-Za-z0-9._-]{3,30}$/.test(clean)) {
      return { valid: true, clean, needsResolution: false, reason: '' }
    }
    // Likely a channel display name (spaces, &, etc.) -> keep candidate for YouTube handle resolution
    return {
      valid: false,
      clean,
      needsResolution: true,
      reason: `YouTube value "${clean}" is a display name rather than an @handle`
    }
  }

  return { valid: Boolean(clean), clean, needsResolution: false, reason: '' }
}

/**
 * Cleans a handle for storage. For X/IG/TikTok/FB, strips invalid values to "".
 * For YouTube, preserves display-name candidates only if allowYoutubeDisplayName=true so resolver can convert them.
 */
const cleanPlatformHandle = (platform, rawValue = '', { allowYoutubeDisplayName = false } = {}) => {
  const res = validateHandleSyntax(platform, rawValue)
  if (res.valid) return res.clean
  if (platform === 'youtube' && allowYoutubeDisplayName && res.needsResolution) {
    return res.clean
  }
  return ''
}

/**
 * Builds a canonical profile URL for Apify crawlers and UI links.
 */
const buildPlatformProfileUrl = (platform, rawHandle = '', { youtubeTab = '' } = {}) => {
  const plat = String(platform || '').toLowerCase()
  const raw = String(rawHandle || '').trim()
  if (!raw) return ''

  if (plat === 'x') {
    const h = cleanPlatformHandle('x', raw)
    return h ? `https://x.com/${h}` : ''
  }
  if (plat === 'instagram') {
    const h = cleanPlatformHandle('instagram', raw)
    return h ? `https://www.instagram.com/${h}/` : ''
  }
  if (plat === 'tiktok') {
    const h = cleanPlatformHandle('tiktok', raw)
    return h ? `https://www.tiktok.com/@${h}` : ''
  }
  if (plat === 'facebook') {
    const h = cleanPlatformHandle('facebook', raw)
    return h ? `https://www.facebook.com/${h}` : ''
  }
  if (plat === 'youtube') {
    const candidate = extractRawHandleCandidate('youtube', raw)
    if (!candidate) return ''
    const suffix = youtubeTab ? `/${youtubeTab.replace(/^\/+/, '')}` : ''
    if (/^UC[A-Za-z0-9_-]{22}$/.test(candidate)) {
      return `https://www.youtube.com/channel/${candidate}${suffix}`
    }
    if (/^(c|user)\/[A-Za-z0-9._-]+$/i.test(candidate)) {
      return `https://www.youtube.com/${candidate}${suffix}`
    }
    if (/^[A-Za-z0-9._-]{3,30}$/.test(candidate)) {
      return `https://www.youtube.com/@${candidate}${suffix}`
    }
    return ''
  }
  return ''
}

/**
 * Scrapes official social media profile links from an outlet/creator's homepage HTML.
 */
const extractHandlesFromWebsite = async (domainInput = '') => {
  const domain = cleanDomain(domainInput)
  if (!domain) return {}

  const urlsToTry = [`https://${domain}`, `https://www.${domain}`]
  let html = ''

  for (const target of urlsToTry) {
    try {
      const res = await fetch(target, {
        method: 'GET',
        headers: BROWSER_HEADERS,
        redirect: 'follow',
        signal: AbortSignal.timeout(4500)
      })
      if (!res.ok) continue
      const ct = String(res.headers.get('content-type') || '').toLowerCase()
      if (!ct.includes('text/html') && !ct.includes('application/xhtml')) continue
      const text = await res.text()
      if (text && text.length > 200) {
        html = text.slice(0, 400000)
        break
      }
    } catch {
      // try next URL variant
    }
  }

  if (!html) return {}

  // Match only <a ... href="..."> anchor links (never <link> or <script> SDK assets)
  const anchorHrefRegex = /<a\b[^>]*?\bhref=["']([^"'#\s>]+)["']/gi
  const counts = {
    x: new Map(),
    instagram: new Map(),
    tiktok: new Map(),
    facebook: new Map(),
    youtube: new Map()
  }

  const ALLOWED_PROFILE_HOSTS = {
    x: new Set(['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com']),
    instagram: new Set(['instagram.com', 'www.instagram.com']),
    tiktok: new Set(['tiktok.com', 'www.tiktok.com']),
    youtube: new Set(['youtube.com', 'www.youtube.com']),
    facebook: new Set(['facebook.com', 'www.facebook.com', 'fb.com', 'www.fb.com'])
  }

  const recordCandidate = (plat, rawUrl) => {
    try {
      const parsed = new URL(rawUrl)
      if (!ALLOWED_PROFILE_HOSTS[plat]?.has(parsed.hostname.toLowerCase())) return
    } catch {
      return
    }
    // Ignore share/intent/post links
    if (/\/(sharer|share|intent|dialog|plugins|embed|status|p|reel|reels|video|watch|shorts)\b/i.test(rawUrl)) {
      return
    }
    const check = validateHandleSyntax(plat, rawUrl)
    if (!check.valid || !check.clean) return
    const map = counts[plat]
    const key = check.clean.toLowerCase()
    const prev = map.get(key)
    map.set(key, { handle: check.clean, count: (prev?.count || 0) + 1 })
  }

  let match
  while ((match = anchorHrefRegex.exec(html)) !== null) {
    const href = match[1]
    if (!/^https?:\/\//i.test(href)) continue
    const lower = href.toLowerCase()
    if (lower.includes('x.com/') || lower.includes('twitter.com/')) {
      recordCandidate('x', href)
    } else if (lower.includes('instagram.com/')) {
      recordCandidate('instagram', href)
    } else if (lower.includes('tiktok.com/@')) {
      recordCandidate('tiktok', href)
    } else if (lower.includes('youtube.com/')) {
      recordCandidate('youtube', href)
    } else if (lower.includes('facebook.com/') || lower.includes('fb.com/')) {
      recordCandidate('facebook', href)
    }
  }

  const domainStem = domain.split('.')[0].replace(/[^a-z0-9]/g, '')
  const discovered = {}
  for (const [plat, map] of Object.entries(counts)) {
    if (map.size === 0) continue
    const scored = [...map.values()].map(entry => {
      const hNorm = entry.handle.toLowerCase().replace(/[^a-z0-9]/g, '')
      const brandBonus =
        domainStem.length >= 3 && (hNorm.includes(domainStem) || domainStem.includes(hNorm))
          ? 10
          : 0
      return { ...entry, score: entry.count + brandBonus }
    })
    const best = scored.sort((a, b) => b.score - a.score)[0]
    if (best?.handle) {
      discovered[plat] = best.handle
    }
  }
  return discovered
}

const normalizeAlphaNum = (str = '') => String(str || '').toLowerCase().replace(/[^a-z0-9]/g, '')

/**
 * Checks whether a YouTube @handle or channel ID resolves to a live 200 channel page,
 * and falls back to yt-search to resolve display names or wrong @handles.
 */
const verifyOrResolveYouTubeHandle = async (rawYoutube = '', sourceName = '') => {
  const check = validateHandleSyntax('youtube', rawYoutube)

  // 1. Direct HTTP check if syntactically valid @handle or UC... channel ID
  if (check.valid && check.clean) {
    const profileUrl = buildPlatformProfileUrl('youtube', check.clean)
    if (profileUrl) {
      try {
        const res = await fetch(profileUrl, {
          method: 'HEAD',
          headers: BROWSER_HEADERS,
          redirect: 'follow',
          signal: AbortSignal.timeout(4000)
        })
        if (res.status === 200) {
          return { handle: check.clean, status: 'verified' }
        }
        // Only treat explicit 404 as non-existent; other statuses stay unverified
        if (res.status !== 404) {
          return { handle: check.clean, status: 'unverified' }
        }
      } catch {
        return { handle: check.clean, status: 'unverified' }
      }
    }
  }

  // 2. Fallback resolution via yt-search for display names or 404 @handles
  // Prefer sourceName when a syntactically valid @handle returned 404
  const query = String((check.valid ? (sourceName || rawYoutube) : (rawYoutube || sourceName)) || '').trim()
  if (!query) return { handle: '', status: 'unverified' }

  try {
    const yts = require('yt-search')
    const searchRes = await Promise.race([
      yts({ query }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('yt-search timeout')), 4500))
    ])

    const channels = Array.isArray(searchRes?.channels) ? searchRes.channels : []
    const targetTokens = [normalizeAlphaNum(rawYoutube), normalizeAlphaNum(sourceName)].filter(Boolean)

    for (const ch of channels.slice(0, 4)) {
      const chNameNorm = normalizeAlphaNum(ch.name)
      const candidate = cleanPlatformHandle('youtube', ch.url || '')
      if (!candidate) continue
      const candNorm = normalizeAlphaNum(candidate)

      const matchesTarget = targetTokens.some(tok =>
        tok && (
          chNameNorm.includes(tok) ||
          tok.includes(chNameNorm) ||
          candNorm.includes(tok) ||
          tok.includes(candNorm)
        )
      )
      if (matchesTarget) {
        return { handle: candidate, status: 'verified' }
      }
    }

    // Also check top video author URL if channels list didn't match directly
    const videos = Array.isArray(searchRes?.videos) ? searchRes.videos : []
    for (const v of videos.slice(0, 4)) {
      const authorNameNorm = normalizeAlphaNum(v.author?.name)
      const candidate = cleanPlatformHandle('youtube', v.author?.url || '')
      if (!candidate) continue
      const matchesTarget = targetTokens.some(tok =>
        tok && authorNameNorm && (authorNameNorm === tok || authorNameNorm.includes(tok) || tok.includes(authorNameNorm))
      )
      if (matchesTarget) {
        return { handle: candidate, status: 'verified' }
      }
    }
  } catch {
    // yt-search unavailable or timed out
  }

  if (check.valid) {
    return { handle: check.clean, status: 'invalid' }
  }
  return { handle: '', status: 'invalid' }
}

/**
 * Fast live existence check for TikTok via TikTok's public profile / oEmbed endpoint.
 * Never marks invalid on 403/429/network timeouts — only on explicit 404 / non-existent profile.
 */
const verifyTikTokHandleLive = async (handle) => {
  if (!handle) return 'unverified'
  try {
    const res = await fetch(`https://www.tiktok.com/@${encodeURIComponent(handle)}`, {
      method: 'GET',
      headers: BROWSER_HEADERS,
      redirect: 'follow',
      signal: AbortSignal.timeout(3800)
    })
    if (res.status === 404) return 'invalid'
    if (res.ok) {
      const snippet = (await res.text()).slice(0, 120000)
      if (snippet.includes('"statusCode":10202') || snippet.includes('"statusCode":10221')) {
        return 'invalid'
      }
      if (
        snippet.toLowerCase().includes(`"uniqueid":"${handle.toLowerCase()}"`) ||
        snippet.toLowerCase().includes(`/@${handle.toLowerCase()}`)
      ) {
        return 'verified'
      }
    }
    return 'unverified'
  } catch {
    return 'unverified'
  }
}

/**
 * Fast live existence check for X via publish.twitter.com oEmbed.
 */
const verifyXHandleLive = async (handle) => {
  if (!handle) return 'unverified'
  try {
    const profileUrl = `https://twitter.com/${encodeURIComponent(handle)}`
    const oembedUrl = `https://publish.twitter.com/oembed?url=${encodeURIComponent(profileUrl)}&omit_script=true`
    const res = await fetch(oembedUrl, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': BROWSER_HEADERS['User-Agent'] },
      signal: AbortSignal.timeout(3500)
    })
    if (res.status === 200) return 'verified'
    if (res.status === 404) return 'invalid'
    return 'unverified'
  } catch {
    return 'unverified'
  }
}

/**
 * Cleans, enriches from official website domain, and optionally verifies/resolves handles across all platforms.
 */
const verifyAndResolveHandles = async (
  rawHandles = {},
  { sourceName = '', verifyNetwork = true, preferWebsiteLinks = true } = {}
) => {
  const domain = cleanDomain(rawHandles.domain)
  const rssUrl = /^https?:\/\//i.test(String(rawHandles.rssUrl || '').trim())
    ? String(rawHandles.rssUrl).trim()
    : ''

  const handles = {
    x: cleanPlatformHandle('x', rawHandles.x),
    instagram: cleanPlatformHandle('instagram', rawHandles.instagram),
    tiktok: cleanPlatformHandle('tiktok', rawHandles.tiktok),
    facebook: cleanPlatformHandle('facebook', rawHandles.facebook),
    youtube: cleanPlatformHandle('youtube', rawHandles.youtube, { allowYoutubeDisplayName: true }),
    domain,
    rssUrl
  }

  const handleStatus = {
    x: 'unverified',
    instagram: 'unverified',
    tiktok: 'unverified',
    facebook: 'unverified',
    youtube: 'unverified',
    lastVerifiedAt: verifyNetwork ? new Date() : null
  }

  // Flag any syntactically rejected non-empty inputs
  for (const plat of ['x', 'instagram', 'tiktok', 'facebook']) {
    if (String(rawHandles[plat] || '').trim() && !handles[plat]) {
      handleStatus[plat] = 'invalid'
    }
  }

  if (!verifyNetwork) {
    // Ensure youtube doesn't store raw spaces if network resolution is off
    handles.youtube = cleanPlatformHandle('youtube', handles.youtube, { allowYoutubeDisplayName: false })
    if (String(rawHandles.youtube || '').trim() && !handles.youtube) {
      handleStatus.youtube = 'invalid'
    }
    return { handles, handleStatus }
  }

  // 1. Scrape official website domain links (ground-truth override/fill)
  if (domain) {
    const siteHandles = await extractHandlesFromWebsite(domain)
    for (const plat of ['x', 'instagram', 'tiktok', 'facebook', 'youtube']) {
      if (siteHandles[plat]) {
        if (preferWebsiteLinks || !handles[plat]) {
          handles[plat] = siteHandles[plat]
          handleStatus[plat] = 'verified'
        } else if (handles[plat].toLowerCase() === siteHandles[plat].toLowerCase()) {
          handles[plat] = siteHandles[plat]
          handleStatus[plat] = 'verified'
        }
      }
    }
  }

  // 2. Run parallel live checks for YouTube, X, and TikTok where not already verified by website
  const tasks = []

  if (handles.youtube && handleStatus.youtube !== 'verified') {
    tasks.push(
      verifyOrResolveYouTubeHandle(handles.youtube, sourceName).then(ytRes => {
        handles.youtube = ytRes.handle || ''
        handleStatus.youtube = ytRes.status
      })
    )
  } else if (!handles.youtube && sourceName && !domain) {
    // leave empty if none provided
  }

  if (handles.x && handleStatus.x !== 'verified') {
    tasks.push(
      verifyXHandleLive(handles.x).then(st => {
        handleStatus.x = st
      })
    )
  }

  if (handles.tiktok && handleStatus.tiktok !== 'verified') {
    tasks.push(
      verifyTikTokHandleLive(handles.tiktok).then(st => {
        handleStatus.tiktok = st
      })
    )
  }

  await Promise.allSettled(tasks)

  return { handles, handleStatus }
}

/**
 * Runs an async mapper with bounded concurrency.
 */
const mapWithConcurrency = async (items = [], concurrency = 5, workerFn) => {
  const results = new Array(items.length)
  let nextIdx = 0

  const runWorker = async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++
      results[idx] = await workerFn(items[idx], idx)
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => runWorker())
  await Promise.all(workers)
  return results
}

module.exports = {
  isPrivateOrLocalHost,
  cleanDomain,
  normalizeMediaSourceUrl,
  extractRawHandleCandidate,
  validateHandleSyntax,
  cleanPlatformHandle,
  buildPlatformProfileUrl,
  extractHandlesFromWebsite,
  verifyOrResolveYouTubeHandle,
  verifyTikTokHandleLive,
  verifyXHandleLive,
  verifyAndResolveHandles,
  mapWithConcurrency
}
