const net = require('net')
const { resolveHandlesFromWikidata } = require('./wikidataResolver')
const {
  lookupVerifiedAccount,
  upsertVerifiedAccount,
  isDedicatedDomain
} = require('../services/verifiedAccountService')
const { resolveMissingHandlesViaApify } = require('../services/apifyHandleResolver')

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
    'reporthistory', 'logout', 'signin', ' hashtag', 'hashtag', 'live', 'redirect'
  ])
}

const ALLOWED_PROFILE_HOSTS = {
  x: new Set(['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com']),
  instagram: new Set(['instagram.com', 'www.instagram.com']),
  tiktok: new Set(['tiktok.com', 'www.tiktok.com']),
  youtube: new Set(['youtube.com', 'www.youtube.com']),
  facebook: new Set(['facebook.com', 'www.facebook.com', 'fb.com', 'www.fb.com'])
}

const LINK_IN_BIO_HOSTS = new Set([
  'linktr.ee',
  'www.linktr.ee',
  'beacons.ai',
  'www.beacons.ai',
  'solo.to',
  'www.solo.to',
  'hoo.be',
  'www.hoo.be',
  'bio.site',
  'www.bio.site'
])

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
    val = val.replace(/\/(videos|shorts|streams|featured|community|playlists|about)\/?$/i, '').trim()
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

const normalizeAlphaNum = (str = '') => String(str || '').toLowerCase().replace(/[^a-z0-9]/g, '')

const sharesIdentitySignal = (expectedName = '', actualHandle = '', actualDisplayName = '', { strict = false } = {}) => {
  const expectedClean = String(expectedName || '').replace(/\s*\([^)]*\)\s*/g, ' ').trim()
  if (!expectedClean) return true
  const expCompact = normalizeAlphaNum(expectedClean.replace(/^the\s+/i, ''))
  if (!expCompact || expCompact.length < 3) return true

  const handleCompact = normalizeAlphaNum(actualHandle)
  const displayCompact = normalizeAlphaNum(actualDisplayName)

  if (handleCompact && (handleCompact === expCompact || (!strict && (handleCompact.includes(expCompact) || expCompact.includes(handleCompact))))) {
    return true
  }
  if (displayCompact && (displayCompact === expCompact || displayCompact.includes(expCompact) || (!strict && expCompact.includes(displayCompact)))) {
    return true
  }

  const tokens = expectedClean
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 3 && !['the', 'and', 'podcast', 'show', 'magazine', 'media', 'news', 'official', 'channel', 'network'].includes(t))

  if (tokens.length > 0) {
    const matchedCount = tokens.filter(tok => handleCompact.includes(tok) || displayCompact.includes(tok)).length
    if (strict) {
      if (matchedCount >= Math.max(1, Math.ceil(tokens.length * 0.75))) {
        return true
      }
    } else if (matchedCount > 0) {
      return true
    }
  }

  const allWords = expectedClean.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean)
  if (allWords.length >= 2) {
    const initials = allWords.map(w => w[0]).join('')
    if (initials.length >= 3 && (handleCompact === initials || (!strict && (handleCompact.includes(initials) || displayCompact.includes(initials))))) {
      return true
    }
  }

  const parenMatch = String(expectedName || '').match(/\(([^)]{2,24})\)/)
  if (parenMatch) {
    const aliasComp = normalizeAlphaNum(parenMatch[1])
    if (aliasComp.length >= 2 && (handleCompact.includes(aliasComp) || displayCompact.includes(aliasComp))) {
      return true
    }
  }

  return false
}

const classifySocialUrlToBucket = (rawUrl = '', counts, weight = 1, extra = {}) => {
  const cleanedUrl = String(rawUrl || '')
    .replace(/\\u002F/gi, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/')
    .trim()

  if (!/^https?:\/\//i.test(cleanedUrl)) return

  let parsed
  try {
    parsed = new URL(cleanedUrl)
  } catch {
    return
  }

  const host = parsed.hostname.toLowerCase()
  if (isPrivateOrLocalHost(host)) return

  if (LINK_IN_BIO_HOSTS.has(host) && parsed.pathname.length > 1) {
    if (extra.linkInBioUrls) extra.linkInBioUrls.add(parsed.toString())
    return
  }

  // Reject share/intent/post URLs
  if (/\/(sharer|share|intent|dialog|plugins|embed|status|p|reel|reels|video|watch|shorts)\b/i.test(parsed.pathname)) {
    return
  }

  for (const plat of ['x', 'instagram', 'tiktok', 'youtube', 'facebook']) {
    if (ALLOWED_PROFILE_HOSTS[plat]?.has(host)) {
      const check = validateHandleSyntax(plat, parsed.toString())
      if (!check.valid || !check.clean) return
      const map = counts[plat]
      const key = check.clean.toLowerCase()
      const prev = map.get(key)
      map.set(key, { handle: check.clean, count: (prev?.count || 0) + weight })
      return
    }
  }

  if (extra.domains && isDedicatedDomain(host)) {
    const cleanDom = host.replace(/^www\./, '')
    extra.domains.set(cleanDom, (extra.domains.get(cleanDom) || 0) + weight)
  }
}

const collectJsonLdSameAsUrls = (node, out = []) => {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) collectJsonLdSameAsUrls(item, out)
    return out
  }
  if (node.sameAs) {
    const list = Array.isArray(node.sameAs) ? node.sameAs : [node.sameAs]
    for (const u of list) {
      if (typeof u === 'string' && /^https?:\/\//i.test(u.trim())) {
        out.push(u.trim())
      }
    }
  }
  if (Array.isArray(node['@graph'])) {
    collectJsonLdSameAsUrls(node['@graph'], out)
  }
  return out
}

const pickWinnersFromCounts = (counts, brandStem = '') => {
  const stem = normalizeAlphaNum(brandStem)
  const discovered = {}
  for (const [plat, map] of Object.entries(counts)) {
    if (!map || map.size === 0) continue
    const scored = [...map.values()].map(entry => {
      const hNorm = normalizeAlphaNum(entry.handle)
      const brandBonus =
        stem.length >= 3 && (hNorm.includes(stem) || stem.includes(hNorm))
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

/**
 * Extracts official social handles & dedicated website from a Link-in-Bio page
 * (linktr.ee, beacons.ai, solo.to, hoo.be, bio.site).
 */
const extractHandlesFromLinkInBio = async (linkUrl = '', brandHint = '') => {
  const raw = String(linkUrl || '').trim()
  if (!raw) return {}

  let parsed
  try {
    parsed = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
  } catch {
    return {}
  }

  if (!LINK_IN_BIO_HOSTS.has(parsed.hostname.toLowerCase()) || isPrivateOrLocalHost(parsed.hostname)) {
    return {}
  }

  try {
    const res = await fetch(parsed.toString(), {
      method: 'GET',
      headers: BROWSER_HEADERS,
      redirect: 'follow',
      signal: AbortSignal.timeout(3800)
    })
    if (!res.ok) return {}
    const html = (await res.text()).slice(0, 350000)
    if (!html) return {}

    const counts = {
      x: new Map(),
      instagram: new Map(),
      tiktok: new Map(),
      facebook: new Map(),
      youtube: new Map()
    }
    const domains = new Map()

    // 1. Anchor tags
    const anchorRegex = /<a\b[^>]*?\bhref=["']([^"'#\s>]+)["']/gi
    let match
    while ((match = anchorRegex.exec(html)) !== null) {
      classifySocialUrlToBucket(match[1], counts, 2, { domains })
    }

    // 2. Embedded __NEXT_DATA__ / JSON URLs on Linktree/Beacons
    const jsonUrlRegex = /https?:\\?\/\\?\/(?:www\.)?(?:x\.com|twitter\.com|instagram\.com|tiktok\.com|youtube\.com|facebook\.com)\/[A-Za-z0-9._@/-]{2,70}/gi
    while ((match = jsonUrlRegex.exec(html)) !== null) {
      classifySocialUrlToBucket(match[0], counts, 1, { domains })
    }

    const stem = brandHint || parsed.pathname.split('/').filter(Boolean)[0] || ''
    const winners = pickWinnersFromCounts(counts, stem)
    if (domains.size > 0) {
      const topDomain = [...domains.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
      if (topDomain) winners.domain = topDomain
    }
    return winners
  } catch {
    return {}
  }
}

/**
 * Scrapes official social media profile links from an outlet/creator's homepage HTML,
 * Schema.org JSON-LD `sameAs` blocks, optional `/about` fallback, and any linked Link-in-Bio.
 */
const extractHandlesFromWebsite = async (domainInput = '') => {
  const domain = cleanDomain(domainInput)
  if (!domain) return {}

  const fetchHtmlSafe = async (url, timeoutMs = 4500) => {
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: BROWSER_HEADERS,
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs)
      })
      if (!res.ok) return ''
      const ct = String(res.headers.get('content-type') || '').toLowerCase()
      if (!ct.includes('text/html') && !ct.includes('application/xhtml')) return ''
      const text = await res.text()
      return text && text.length > 200 ? text.slice(0, 400000) : ''
    } catch {
      return ''
    }
  }

  let html = await fetchHtmlSafe(`https://${domain}`)
  let baseOrigin = `https://${domain}`
  if (!html) {
    html = await fetchHtmlSafe(`https://www.${domain}`)
    baseOrigin = `https://www.${domain}`
  }
  if (!html) return {}

  const counts = {
    x: new Map(),
    instagram: new Map(),
    tiktok: new Map(),
    facebook: new Map(),
    youtube: new Map()
  }
  const linkInBioUrls = new Set()
  let aboutPath = ''

  const scanHtmlIntoCounts = (pageHtml) => {
    // 1. Schema.org JSON-LD `sameAs` (highest fidelity declared identity graph)
    const ldRegex = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
    let ldMatch
    while ((ldMatch = ldRegex.exec(pageHtml)) !== null) {
      try {
        const parsedJson = JSON.parse(ldMatch[1].trim())
        const sameAsUrls = collectJsonLdSameAsUrls(parsedJson)
        for (const u of sameAsUrls) {
          classifySocialUrlToBucket(u, counts, 15, { linkInBioUrls })
        }
      } catch {
        // Fallback regex inside malformed JSON-LD block
        const rawUrls = ldMatch[1].match(/https?:\\?\/\\?\/[^"'\s,\\]+/gi) || []
        for (const u of rawUrls) {
          classifySocialUrlToBucket(u, counts, 8, { linkInBioUrls })
        }
      }
    }

    // 2. Standard <a href="..."> links
    const anchorHrefRegex = /<a\b[^>]*?\bhref=["']([^"'#\s>]+)["']/gi
    let match
    while ((match = anchorHrefRegex.exec(pageHtml)) !== null) {
      const href = match[1]
      if (/^https?:\/\//i.test(href)) {
        classifySocialUrlToBucket(href, counts, 1, { linkInBioUrls })
      } else if (!aboutPath && /^\/(about|about-us|contact|connect)\/?$/i.test(href)) {
        aboutPath = href
      }
    }
  }

  scanHtmlIntoCounts(html)

  const foundCount = Object.values(counts).filter(m => m.size > 0).length
  if (foundCount < 2 && aboutPath) {
    const aboutHtml = await fetchHtmlSafe(`${baseOrigin}${aboutPath}`, 2800)
    if (aboutHtml) scanHtmlIntoCounts(aboutHtml)
  }

  const domainStem = domain.split('.')[0]
  const discovered = pickWinnersFromCounts(counts, domainStem)

  // Hop Link-in-Bio if linked from the official website and some platforms are still missing
  if (linkInBioUrls.size > 0 && Object.keys(discovered).length < 4) {
    const bioHandles = await extractHandlesFromLinkInBio([...linkInBioUrls][0], domainStem)
    for (const plat of ['x', 'instagram', 'tiktok', 'facebook', 'youtube']) {
      if (!discovered[plat] && bioHandles[plat]) {
        discovered[plat] = bioHandles[plat]
      }
    }
  }

  return discovered
}

/**
 * Scrapes a creator/podcast's public YouTube channel HTML (Schema.org `sameAs` + `ytInitialData`)
 * to extract their canonical `@handle` plus official linked Instagram, TikTok, X,
 * Facebook, Website Domain, and Link-in-Bio handles for $0.
 */
const extractSocialLinksFromYouTubeChannel = async (rawYoutube = '', sourceName = '') => {
  const baseProfileUrl = buildPlatformProfileUrl('youtube', rawYoutube)
  if (!baseProfileUrl) return {}

  try {
    const res = await fetch(baseProfileUrl, {
      method: 'GET',
      headers: BROWSER_HEADERS,
      redirect: 'follow',
      signal: AbortSignal.timeout(5000)
    })
    if (!res.ok) return {}
    // Note: YouTube places JSON-LD `sameAs` & ytInitialData after ~850KB of inline Polymer CSS/JS
    const html = (await res.text()).slice(0, 3200000)
    if (!html) return {}

    const counts = {
      x: new Map(),
      instagram: new Map(),
      tiktok: new Map(),
      facebook: new Map(),
      youtube: new Map()
    }
    const linkInBioUrls = new Set()
    const domains = new Map()

    // 1. Canonical @handle upgrade (converts UC... channel IDs to clean @handle)
    let canonicalYoutubeHandle = ''
    const vanityMatch =
      html.match(/<link\s+rel="canonical"\s+href="https:\/\/www\.youtube\.com\/@([A-Za-z0-9._-]{3,30})"/i) ||
      html.match(/"canonicalBaseUrl":"\/@([A-Za-z0-9._-]{3,30})"/) ||
      html.match(/"vanityChannelUrl":"https?:\/\/www\.youtube\.com\/@([A-Za-z0-9._-]{3,30})"/i)

    if (vanityMatch?.[1]) {
      canonicalYoutubeHandle = vanityMatch[1]
    }

    // 2. Extract YouTube's embedded Schema.org `"sameAs":[...]` social identity links!
    const sameAsArrayRegex = /"sameAs"\s*:\s*\[([^\]]{1,4000})\]/gi
    let match
    while ((match = sameAsArrayRegex.exec(html)) !== null) {
      const urlMatches = match[1].match(/https?:\\?\/\\?\/[^"'\s,\\]+/gi) || []
      for (const u of urlMatches) {
        classifySocialUrlToBucket(u, counts, 15, { linkInBioUrls, domains })
      }
    }

    // 3. Extract YouTube redirect links (`youtube.com/redirect?...&q=<encoded_url>`)
    const redirectRegex = /youtube\.com\/redirect\?[^"'\s<>]*?(?:\\u0026|&amp;|&|\?)q=([^"'\s&\\<>]+)/gi
    while ((match = redirectRegex.exec(html)) !== null) {
      try {
        const decoded = decodeURIComponent(match[1].replace(/\\u0026.*/, ''))
        classifySocialUrlToBucket(decoded, counts, 5, { linkInBioUrls, domains })
      } catch {
        // ignore malformed encoding
      }
    }

    // 4. Extract `channelExternalLinkViewModel` / `linkChannelViewModel` bare domain+path links
    const linkModelRegex = /"link":\{"content":"([A-Za-z0-9.-]+\.[A-Za-z]{2,10}\/[^"\\]{1,100})"/g
    while ((match = linkModelRegex.exec(html)) !== null) {
      classifySocialUrlToBucket(`https://${match[1]}`, counts, 5, { linkInBioUrls, domains })
    }

    const brandStem = canonicalYoutubeHandle || sourceName
    const discovered = pickWinnersFromCounts(counts, brandStem)
    if (canonicalYoutubeHandle) {
      discovered.youtube = canonicalYoutubeHandle
    }

    if (domains.size > 0) {
      const bestDomain = [...domains.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
      if (bestDomain) discovered.domain = bestDomain
    }

    // 5. Hop Link-in-Bio if linked in YouTube channel profile
    if (linkInBioUrls.size > 0) {
      const bioHandles = await extractHandlesFromLinkInBio([...linkInBioUrls][0], brandStem)
      for (const plat of ['x', 'instagram', 'tiktok', 'facebook']) {
        if (!discovered[plat] && bioHandles[plat]) {
          discovered[plat] = bioHandles[plat]
        }
      }
      if (!discovered.domain && bioHandles.domain) {
        discovered.domain = bioHandles.domain
      }
    }

    return discovered
  } catch {
    return {}
  }
}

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
          method: 'GET',
          headers: BROWSER_HEADERS,
          redirect: 'follow',
          signal: AbortSignal.timeout(4200)
        })
        if (res.status === 200) {
          const snippet = (await res.text()).slice(0, 220000)
          const titleMatch = snippet.match(/<meta\s+property="og:title"\s+content="([^"]+)"/i)
          const channelTitle = titleMatch?.[1] || ''
          const vanityMatch = snippet.match(/"canonicalBaseUrl":"\/@([A-Za-z0-9._-]{3,30})"/)
          const resolvedClean = vanityMatch?.[1] || check.clean

          if (sourceName && !sharesIdentitySignal(sourceName, resolvedClean, channelTitle)) {
            // Syntactically valid handle belongs to an unrelated YouTube channel -> fall through to yt-search
          } else {
            return { handle: resolvedClean, status: 'verified', channelTitle }
          }
        } else if (res.status !== 404) {
          return { handle: check.clean, status: 'unverified' }
        }
      } catch {
        return { handle: check.clean, status: 'unverified' }
      }
    }
  }

  // 2. Fallback resolution via yt-search for display names, missing handles, or wrong @handles
  const query = String((check.valid ? (sourceName || rawYoutube) : (rawYoutube || sourceName)) || '').trim()
  if (!query) return { handle: '', status: 'unverified' }

  try {
    const yts = require('yt-search')
    const searchRes = await Promise.race([
      yts({ query }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('yt-search timeout')), 4500))
    ])

    const channels = Array.isArray(searchRes?.channels) ? searchRes.channels : []
    const targetTokens = [normalizeAlphaNum(rawYoutube), normalizeAlphaNum(sourceName)].filter(t => t.length >= 3)
    const strictSearch = !rawYoutube

    for (const ch of channels.slice(0, 4)) {
      const chNameNorm = normalizeAlphaNum(ch.name)
      const candidate = cleanPlatformHandle('youtube', ch.url || '')
      if (!candidate) continue
      const candNorm = normalizeAlphaNum(candidate)

      const matchesTarget = targetTokens.some(tok =>
        (chNameNorm && (chNameNorm.includes(tok) || tok.includes(chNameNorm))) ||
        (candNorm && (candNorm.includes(tok) || tok.includes(candNorm)))
      )
      if (matchesTarget && (!sourceName || sharesIdentitySignal(sourceName, candidate, ch.name, { strict: strictSearch }))) {
        return { handle: candidate, status: 'verified', channelTitle: ch.name || '' }
      }
    }

    const videos = Array.isArray(searchRes?.videos) ? searchRes.videos : []
    for (const v of videos.slice(0, 4)) {
      const authorNameNorm = normalizeAlphaNum(v.author?.name)
      const candidate = cleanPlatformHandle('youtube', v.author?.url || '')
      if (!candidate) continue
      const matchesTarget = targetTokens.some(tok =>
        authorNameNorm && (authorNameNorm === tok || authorNameNorm.includes(tok) || tok.includes(authorNameNorm))
      )
      if (matchesTarget && (!sourceName || sharesIdentitySignal(sourceName, candidate, v.author?.name || '', { strict: strictSearch }))) {
        return { handle: candidate, status: 'verified', channelTitle: v.author?.name || '' }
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
 * Fast live existence & author-identity check for TikTok via public profile HTML.
 * Never marks invalid on 403/429/network timeouts — only on explicit 404 / non-existent profile
 * or clear identity mismatch when expectedName is supplied.
 */
const verifyTikTokHandleLive = async (handle, { expectedName = '' } = {}) => {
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
      const snippet = (await res.text()).slice(0, 150000)
      if (snippet.includes('"statusCode":10202') || snippet.includes('"statusCode":10221')) {
        return 'invalid'
      }
      const lower = snippet.toLowerCase()
      if (
        lower.includes(`"uniqueid":"${handle.toLowerCase()}"`) ||
        lower.includes(`/@${handle.toLowerCase()}`)
      ) {
        if (expectedName) {
          const nickMatch = snippet.match(/"nickname":"([^"]{1,80})"/)
          const nickname = nickMatch?.[1] || ''
          if (nickname && !sharesIdentitySignal(expectedName, handle, nickname)) {
            return 'invalid'
          }
        }
        return 'verified'
      }
    }
    return 'unverified'
  } catch {
    return 'unverified'
  }
}

/**
 * Fast live existence & author-identity check for X via publish.twitter.com oEmbed.
 */
const verifyXHandleLive = async (handle, { expectedName = '' } = {}) => {
  if (!handle) return 'unverified'
  try {
    const profileUrl = `https://twitter.com/${encodeURIComponent(handle)}`
    const oembedUrl = `https://publish.twitter.com/oembed?url=${encodeURIComponent(profileUrl)}&omit_script=true`
    const res = await fetch(oembedUrl, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': BROWSER_HEADERS['User-Agent'] },
      signal: AbortSignal.timeout(3500)
    })
    if (res.status === 200) {
      if (expectedName) {
        try {
          const body = await res.json()
          const authorName = String(body?.author_name || '').trim()
          if (authorName && !sharesIdentitySignal(expectedName, handle, authorName)) {
            return 'invalid'
          }
        } catch {
          // ignore JSON parse errors on 200
        }
      }
      return 'verified'
    }
    if (res.status === 404) return 'invalid'
    return 'unverified'
  } catch {
    return 'unverified'
  }
}

/**
 * 6-Tier Deterministic Handle Resolution & Verification Waterfall:
 *  Tier 1: MongoDB VerifiedAccount Registry (cross-niche cache)
 *  Tier 2: English Wikipedia + Wikidata Knowledge Graph (P2002/P2003/P7085/P2013/P11245/P2397/P856)
 *  Tier 3: Official Website (<a href> + Schema.org JSON-LD `sameAs` + /about + Link-in-Bio)
 *  Tier 4: YouTube Channel resolution + Channel `/about` external social links + Link-in-Bio
 *  Tier 5: Free live HTTP/oEmbed probes with author-name corroboration (X, TikTok, YouTube)
 *  Tier 6: Optional Apify User-Search Fallback + Anti-Parody Scorer (single-source / self-healing)
 */
const verifyAndResolveHandles = async (
  rawHandles = {},
  {
    sourceName = '',
    aliases = [],
    category = '',
    nicheKeywords = [],
    verifyNetwork = true,
    preferWebsiteLinks = true,
    useRegistry = true,
    useWikidata = true,
    useYouTubeLinks = true,
    useApifySearch = false,
    strictDropUnverified = false,
    persistToRegistry = true,
    isCustom = false
  } = {}
) => {
  const initialDomain = cleanDomain(rawHandles.domain)
  const rssUrl = /^https?:\/\//i.test(String(rawHandles.rssUrl || '').trim())
    ? String(rawHandles.rssUrl).trim()
    : ''

  const handles = {
    x: cleanPlatformHandle('x', rawHandles.x),
    instagram: cleanPlatformHandle('instagram', rawHandles.instagram),
    tiktok: cleanPlatformHandle('tiktok', rawHandles.tiktok),
    facebook: cleanPlatformHandle('facebook', rawHandles.facebook),
    youtube: cleanPlatformHandle('youtube', rawHandles.youtube, { allowYoutubeDisplayName: true }),
    domain: initialDomain,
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

  const handleProvenance = {
    x: '',
    instagram: '',
    tiktok: '',
    facebook: '',
    youtube: '',
    domain: initialDomain ? 'hint' : ''
  }

  let wikidataId = ''
  let wikipediaUrl = ''
  let wikidataLinkInBio = ''
  const followerCounts = {}

  for (const plat of ['x', 'instagram', 'tiktok', 'facebook']) {
    if (String(rawHandles[plat] || '').trim() && !handles[plat]) {
      handleStatus[plat] = 'invalid'
    }
  }

  if (!verifyNetwork) {
    handles.youtube = cleanPlatformHandle('youtube', handles.youtube, { allowYoutubeDisplayName: false })
    if (String(rawHandles.youtube || '').trim() && !handles.youtube) {
      handleStatus.youtube = 'invalid'
    }
    return { handles, handleStatus, handleProvenance, wikidataId, wikipediaUrl }
  }

  const applyVerifiedHandle = (plat, cleanVal, provenance, { overwrite = true } = {}) => {
    if (!cleanVal) return
    if (plat === 'domain') {
      const dom = cleanDomain(cleanVal)
      if (dom && (overwrite || !handles.domain)) {
        handles.domain = dom
        handleProvenance.domain = provenance
      }
      return
    }
    const validClean = cleanPlatformHandle(plat, cleanVal, { allowYoutubeDisplayName: false })
    if (!validClean) return
    if (overwrite || handleStatus[plat] !== 'verified' || !handles[plat]) {
      handles[plat] = validClean
      handleStatus[plat] = 'verified'
      handleProvenance[plat] = provenance
    }
  }

  // TIER 1: Global MongoDB VerifiedAccount Registry ($0)
  if (useRegistry && (sourceName || handles.domain)) {
    const cachedEntity = await lookupVerifiedAccount({
      name: sourceName,
      aliases,
      domain: handles.domain
    })
    if (cachedEntity) {
      wikidataId = cachedEntity.wikidataId || ''
      wikipediaUrl = cachedEntity.wikipediaUrl || ''
      for (const plat of ['x', 'instagram', 'tiktok', 'facebook', 'youtube']) {
        if (cachedEntity.handles?.[plat]) {
          applyVerifiedHandle(
            plat,
            cachedEntity.handles[plat],
            cachedEntity.handleProvenance?.[plat] || 'registry',
            { overwrite: true }
          )
        }
      }
      if (cachedEntity.handles?.domain && !handles.domain) {
        applyVerifiedHandle('domain', cachedEntity.handles.domain, cachedEntity.handleProvenance?.domain || 'registry')
      }
      if (cachedEntity.handles?.rssUrl && !handles.rssUrl) {
        handles.rssUrl = cachedEntity.handles.rssUrl
      }
    }
  }

  const allSocialsVerified = () =>
    ['x', 'instagram', 'tiktok', 'facebook', 'youtube'].every(p => handleStatus[p] === 'verified')

  // TIER 2: English Wikipedia + Wikidata Knowledge Graph ($0)
  if (useWikidata && sourceName && !allSocialsVerified()) {
    const wd = await resolveHandlesFromWikidata(sourceName, {
      aliases,
      category,
      domainHint: handles.domain,
      handleHints: handles,
      nicheKeywords
    })

    if (wd.found) {
      wikidataId = wd.wikidataId || wikidataId
      wikipediaUrl = wd.wikipediaUrl || wikipediaUrl
      wikidataLinkInBio = wd.linkInBioUrl || ''

      if (wd.handles?.domain) {
        applyVerifiedHandle('domain', wd.handles.domain, 'wikidata', { overwrite: !initialDomain })
      }
      for (const plat of ['x', 'instagram', 'tiktok', 'facebook', 'youtube']) {
        if (wd.handles?.[plat]) {
          applyVerifiedHandle(plat, wd.handles[plat], 'wikidata', { overwrite: true })
        }
      }
    }
  }

  // TIER 3: Official Website (<a href> + Schema.org JSON-LD `sameAs` + /about + Link-in-Bio) ($0)
  if (handles.domain && !allSocialsVerified()) {
    const siteHandles = await extractHandlesFromWebsite(handles.domain)
    for (const plat of ['x', 'instagram', 'tiktok', 'facebook', 'youtube']) {
      if (siteHandles[plat]) {
        const alreadyWikidata = handleProvenance[plat] === 'wikidata' && handleStatus[plat] === 'verified'
        if (!alreadyWikidata && (preferWebsiteLinks || handleStatus[plat] !== 'verified' || !handles[plat])) {
          applyVerifiedHandle(plat, siteHandles[plat], 'website', { overwrite: true })
        }
      }
    }
  }

  // Hop Wikidata Link-in-Bio if present and handles remain unverified
  if (wikidataLinkInBio && !allSocialsVerified()) {
    const bioHandles = await extractHandlesFromLinkInBio(wikidataLinkInBio, sourceName)
    for (const plat of ['x', 'instagram', 'tiktok', 'facebook', 'youtube']) {
      if (bioHandles[plat] && handleStatus[plat] !== 'verified') {
        applyVerifiedHandle(plat, bioHandles[plat], 'link_in_bio', { overwrite: true })
      }
    }
    if (bioHandles.domain && !handles.domain) {
      applyVerifiedHandle('domain', bioHandles.domain, 'link_in_bio')
    }
  }

  // TIER 4: YouTube Channel Resolution + External Social Graph & Link-in-Bio ($0)
  const shouldSearchYoutubeByName =
    !handles.youtube &&
    Boolean(sourceName) &&
    ['podcasts', 'culture', 'cross_niche', 'custom', ''].includes(String(category || '').toLowerCase())

  if (handles.youtube && handleStatus.youtube !== 'verified') {
    const ytRes = await verifyOrResolveYouTubeHandle(handles.youtube, sourceName)
    if (ytRes.status === 'verified' && ytRes.handle) {
      applyVerifiedHandle('youtube', ytRes.handle, 'live_probe', { overwrite: true })
    } else {
      handles.youtube = ytRes.handle || ''
      handleStatus.youtube = ytRes.status
    }
  } else if (shouldSearchYoutubeByName) {
    const ytRes = await verifyOrResolveYouTubeHandle('', sourceName)
    if (ytRes.status === 'verified' && ytRes.handle) {
      applyVerifiedHandle('youtube', ytRes.handle, 'live_probe', { overwrite: true })
    }
  }

  const needsCrossLinksFromYt =
    useYouTubeLinks &&
    Boolean(handles.youtube) &&
    handleStatus.youtube === 'verified' &&
    (['x', 'instagram', 'tiktok', 'facebook'].some(p => handleStatus[p] !== 'verified') ||
      /^UC[A-Za-z0-9_-]{22}$/.test(handles.youtube))

  if (needsCrossLinksFromYt) {
    const ytLinks = await extractSocialLinksFromYouTubeChannel(handles.youtube, sourceName)
    if (ytLinks.youtube && /^UC[A-Za-z0-9_-]{22}$/.test(handles.youtube)) {
      applyVerifiedHandle('youtube', ytLinks.youtube, handleProvenance.youtube || 'youtube_links', { overwrite: true })
    }
    for (const plat of ['x', 'instagram', 'tiktok', 'facebook']) {
      if (ytLinks[plat] && handleStatus[plat] !== 'verified') {
        applyVerifiedHandle(plat, ytLinks[plat], 'youtube_links', { overwrite: true })
      }
    }
    if (ytLinks.domain && !handles.domain) {
      applyVerifiedHandle('domain', ytLinks.domain, 'youtube_links')
    }
  }

  // TIER 5: Free Live Profile Probes with Author-Name Corroboration ($0)
  const liveTasks = []
  if (handles.x && handleStatus.x !== 'verified') {
    liveTasks.push(
      verifyXHandleLive(handles.x, { expectedName: sourceName }).then(st => {
        handleStatus.x = st
        if (st === 'verified') handleProvenance.x = 'live_probe'
      })
    )
  }
  if (handles.tiktok && handleStatus.tiktok !== 'verified') {
    liveTasks.push(
      verifyTikTokHandleLive(handles.tiktok, { expectedName: sourceName }).then(st => {
        handleStatus.tiktok = st
        if (st === 'verified') handleProvenance.tiktok = 'live_probe'
      })
    )
  }
  if (liveTasks.length > 0) {
    await Promise.allSettled(liveTasks)
  }

  // TIER 6: Optional Apify User-Search Fallback + Anti-Parody Scorer (Targeted Single-Source / Self-Healing)
  if (useApifySearch && sourceName) {
    const missingForApify = ['instagram', 'x', 'tiktok'].filter(p => handleStatus[p] !== 'verified')
    if (missingForApify.length > 0) {
      const verifiedSiblings = {}
      for (const p of ['x', 'instagram', 'tiktok', 'youtube', 'facebook']) {
        if (handleStatus[p] === 'verified' && handles[p]) verifiedSiblings[p] = handles[p]
      }
      const apifyRes = await resolveMissingHandlesViaApify(sourceName, {
        platforms: missingForApify,
        aliases,
        knownDomain: handles.domain,
        verifiedSiblingHandles: verifiedSiblings,
        isCustom
      })
      for (const plat of missingForApify) {
        if (apifyRes.handles[plat]) {
          applyVerifiedHandle(plat, apifyRes.handles[plat], 'apify_search', { overwrite: true })
          if (apifyRes.followerCounts[plat]) {
            followerCounts[plat] = apifyRes.followerCounts[plat]
          }
        }
      }
    }
  }

  // FINAL GATE: Strict Unverified LLM Handle Pruning (when enabled, e.g., 60-source bulk discovery)
  if (strictDropUnverified) {
    for (const plat of ['x', 'instagram', 'tiktok', 'facebook', 'youtube']) {
      if (handleStatus[plat] !== 'verified') {
        handles[plat] = ''
        handleStatus[plat] = 'unverified'
        handleProvenance[plat] = ''
      }
    }
  } else {
    // Even without strict drop, never leave raw spaces in YouTube handle
    handles.youtube = cleanPlatformHandle('youtube', handles.youtube, { allowYoutubeDisplayName: false })
  }

  // Persist verified discoveries organically into the global VerifiedAccount registry
  if (persistToRegistry && sourceName) {
    const hasVerified = ['x', 'instagram', 'tiktok', 'facebook', 'youtube'].some(
      p => handleStatus[p] === 'verified' && Boolean(handles[p])
    )
    if (hasVerified || wikidataId) {
      upsertVerifiedAccount({
        name: sourceName,
        aliases,
        wikidataId,
        wikipediaUrl,
        handles,
        handleProvenance,
        followerCounts
      }).catch(() => {})
    }
  }

  return {
    handles,
    handleStatus,
    handleProvenance,
    wikidataId,
    wikipediaUrl
  }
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
  extractHandlesFromLinkInBio,
  extractHandlesFromWebsite,
  extractSocialLinksFromYouTubeChannel,
  verifyOrResolveYouTubeHandle,
  verifyTikTokHandleLive,
  verifyXHandleLive,
  verifyAndResolveHandles,
  mapWithConcurrency
}
