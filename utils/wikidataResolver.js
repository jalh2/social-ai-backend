/**
 * Zero-cost, zero-hallucination social handle & website resolver powered by
 * English Wikipedia Search + Wikidata Knowledge Graph (MediaWiki Action API).
 *
 * Extracted Wikidata properties:
 *  - P2002 : X (Twitter) username
 *  - P2003 : Instagram username
 *  - P7085 : TikTok username
 *  - P2013 : Facebook username / page slug
 *  - P11245: YouTube @handle (preferred)
 *  - P2397 : YouTube channel ID (UC... fallback when P11245 is absent)
 *  - P856  : Official website URL (or Link-in-Bio / social profile URL)
 */

const WIKIPEDIA_API_URL = 'https://en.wikipedia.org/w/api.php'
const WIKIDATA_API_URL = 'https://www.wikidata.org/w/api.php'

// Wikimedia API etiquette requires a descriptive User-Agent header
const WIKIMEDIA_HEADERS = {
  'User-Agent': 'SocialAI-HandleResolver/1.0 (https://github.com/social-ai; contact@social-ai.local) Node.js',
  Accept: 'application/json'
}

const MEMORY_CACHE_TTL_MS = 6 * 60 * 60 * 1000 // 6 hours
const MEMORY_CACHE_MAX = 600
const memoryCache = new Map()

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

const SOCIAL_HOST_MAP = [
  { platform: 'x', hosts: ['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'] },
  { platform: 'instagram', hosts: ['instagram.com', 'www.instagram.com'] },
  { platform: 'tiktok', hosts: ['tiktok.com', 'www.tiktok.com'] },
  { platform: 'youtube', hosts: ['youtube.com', 'www.youtube.com'] },
  { platform: 'facebook', hosts: ['facebook.com', 'www.facebook.com', 'fb.com', 'www.fb.com'] }
]

const NON_SOURCE_DESCRIPTION_REGEX =
  /\b(wikimedia disambiguation|disambiguation page|chemical compound|taxon|species of|genus of|family of insects|asteroid|galaxy|star in the constellation|municipality in|village in|commune in|town in|county in|river in|mountain in|railway station|metro station|airport in|battle of|treaty of|chromosome|protein-coding gene)\b/i

const POSITIVE_MEDIA_CREATOR_REGEX =
  /\b(youtuber|youtube|podcast|podcaster|magazine|publication|website|news|media|journalist|commentator|streamer|influencer|creator|entrepreneur|businessperson|investor|author|writer|rapper|hip-hop|hip hop|musician|singer|record producer|record label|athlete|fighter|boxer|basketball|football|coach|comedian|actor|television|radio|blog|newsletter|company|brand|software|technology|organization|platform|channel|analyst|educator|scientist)\b/i

const POSITIVE_WIKI_PAREN_REGEX =
  /\((podcast|magazine|website|youtuber|youtube channel|musician|rapper|journalist|author|entrepreneur|company|tv series|talk show|radio show|brand|media|organization|band|comedian|fighter|athlete)\)/i

const NEGATIVE_WIKI_PAREN_REGEX =
  /\((film|song|single|album|ep|novel|poem|painting|sculpture|operetta|opera|roller coaster|ship|aircraft|locomotive|mineral|genus|planet)\)/i

const normalizeMatchText = (value = '') =>
  String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

const stripWikiDisambiguator = (title = '') =>
  String(title || '').replace(/\s*\([^)]*\)\s*$/, '').trim()

const cleanBasicHandle = (platform, raw = '') => {
  const val = String(raw || '').trim().replace(/^@+/, '').split(/[/?#]/)[0].trim()
  if (!val) return ''
  if (platform === 'x') return /^[A-Za-z0-9_]{1,15}$/.test(val) ? val : ''
  if (platform === 'instagram') {
    return /^[A-Za-z0-9._]{1,30}$/.test(val) && !val.endsWith('.') && !val.includes('..') ? val : ''
  }
  if (platform === 'tiktok') {
    return /^[A-Za-z0-9._]{2,24}$/.test(val) && !val.endsWith('.') ? val : ''
  }
  if (platform === 'facebook') {
    return /^[A-Za-z0-9.\-_]{2,80}$/.test(val) ? val : ''
  }
  if (platform === 'youtube_handle') {
    return /^[A-Za-z0-9._-]{3,30}$/.test(val) ? val : ''
  }
  if (platform === 'youtube_channel_id') {
    return /^UC[A-Za-z0-9_-]{22}$/.test(val) ? val : ''
  }
  return ''
}

const cleanSimpleDomain = (rawUrl = '') => {
  try {
    const parsed = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '')
    if (!host || !host.includes('.')) return ''
    return host
  } catch {
    return ''
  }
}

/**
 * Extracts ordered string values from a Wikidata property claim array,
 * skipping deprecated claims and sorting preferred claims before normal claims.
 */
const getOrderedClaimValues = (claims = {}, propId) => {
  const list = Array.isArray(claims[propId]) ? claims[propId] : []
  if (!list.length) return []

  const active = list.filter(c => c && c.rank !== 'deprecated' && c.mainsnak?.snaktype === 'value')
  active.sort((a, b) => {
    const rA = a.rank === 'preferred' ? 2 : 1
    const rB = b.rank === 'preferred' ? 2 : 1
    return rB - rA
  })

  const values = []
  for (const claim of active) {
    const dv = claim.mainsnak?.datavalue
    if (!dv) continue
    if (typeof dv.value === 'string' && dv.value.trim()) {
      values.push(dv.value.trim())
    } else if (dv.value && typeof dv.value.id === 'string') {
      values.push(dv.value.id)
    }
  }
  return values
}

const classifyOfficialUrl = (rawUrl = '') => {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.toLowerCase()
    if (LINK_IN_BIO_HOSTS.has(host)) {
      return { kind: 'link_in_bio', url: parsed.toString() }
    }
    for (const entry of SOCIAL_HOST_MAP) {
      if (entry.hosts.includes(host)) {
        const segs = parsed.pathname.split('/').filter(Boolean)
        if (!segs.length) return { kind: 'ignore' }
        if (entry.platform === 'youtube') {
          if (segs[0].startsWith('@')) {
            const h = cleanBasicHandle('youtube_handle', segs[0].slice(1))
            if (h) return { kind: 'social', platform: 'youtube', handle: h }
          }
          if (segs[0].toLowerCase() === 'channel' && segs[1]) {
            const cid = cleanBasicHandle('youtube_channel_id', segs[1])
            if (cid) return { kind: 'social', platform: 'youtube', handle: cid }
          }
          return { kind: 'ignore' }
        }
        const h = cleanBasicHandle(entry.platform, segs[0])
        if (h) return { kind: 'social', platform: entry.platform, handle: h }
        return { kind: 'ignore' }
      }
    }
    const domain = cleanSimpleDomain(rawUrl)
    if (
      domain &&
      ![
        'web.archive.org',
        'archive.org',
        'reddit.com',
        'discord.gg',
        'discord.com',
        'twitch.tv',
        'patreon.com',
        'spotify.com',
        'apple.com',
        'podcasts.apple.com',
        'soundcloud.com',
        'linkedin.com',
        'threads.net',
        'bsky.app',
        't.me'
      ].some(s => domain === s || domain.endsWith(`.${s}`))
    ) {
      return { kind: 'domain', domain }
    }
  } catch {
    // ignore malformed URL
  }
  return { kind: 'ignore' }
}

const extractClaimsFromEntity = (entity = {}) => {
  const claims = entity.claims || {}
  const handles = {
    x: '',
    instagram: '',
    tiktok: '',
    facebook: '',
    youtube: '',
    domain: ''
  }
  let linkInBioUrl = ''

  for (const v of getOrderedClaimValues(claims, 'P2002')) {
    const h = cleanBasicHandle('x', v)
    if (h) { handles.x = h; break }
  }
  for (const v of getOrderedClaimValues(claims, 'P2003')) {
    const h = cleanBasicHandle('instagram', v)
    if (h) { handles.instagram = h; break }
  }
  for (const v of getOrderedClaimValues(claims, 'P7085')) {
    const h = cleanBasicHandle('tiktok', v)
    if (h) { handles.tiktok = h; break }
  }
  for (const v of getOrderedClaimValues(claims, 'P2013')) {
    // Skip purely numeric legacy FB IDs unless no slug exists; prefer readable slugs
    const h = cleanBasicHandle('facebook', v)
    if (h && !/^\d+$/.test(h)) { handles.facebook = h; break }
    if (h && !handles.facebook) handles.facebook = h
  }
  for (const v of getOrderedClaimValues(claims, 'P11245')) {
    const h = cleanBasicHandle('youtube_handle', v)
    if (h) { handles.youtube = h; break }
  }
  if (!handles.youtube) {
    for (const v of getOrderedClaimValues(claims, 'P2397')) {
      const cid = cleanBasicHandle('youtube_channel_id', v)
      if (cid) { handles.youtube = cid; break }
    }
  }

  for (const urlVal of getOrderedClaimValues(claims, 'P856')) {
    const classified = classifyOfficialUrl(urlVal)
    if (classified.kind === 'domain' && !handles.domain) {
      handles.domain = classified.domain
    } else if (classified.kind === 'link_in_bio' && !linkInBioUrl) {
      linkInBioUrl = classified.url
    } else if (classified.kind === 'social' && !handles[classified.platform]) {
      handles[classified.platform] = classified.handle
    }
  }

  const instanceOfIds = getOrderedClaimValues(claims, 'P31')
  return { handles, linkInBioUrl, instanceOfIds }
}

const searchEnglishWikipedia = async (query) => {
  if (!query) return []
  const params = new URLSearchParams({
    action: 'query',
    generator: 'search',
    gsrsearch: query,
    gsrlimit: '5',
    prop: 'pageprops|extracts',
    ppprop: 'wikibase_item',
    exintro: '1',
    explaintext: '1',
    exsentences: '2',
    redirects: '1',
    format: 'json'
  })

  try {
    const res = await fetch(`${WIKIPEDIA_API_URL}?${params.toString()}`, {
      method: 'GET',
      headers: WIKIMEDIA_HEADERS,
      signal: AbortSignal.timeout(4500)
    })
    if (!res.ok) return []
    const body = await res.json()
    const pages = Object.values(body?.query?.pages || {})
    pages.sort((a, b) => (Number(a.index) || 99) - (Number(b.index) || 99))
    return pages
      .filter(p => p?.pageprops?.wikibase_item)
      .map(p => ({
        qid: p.pageprops.wikibase_item,
        wikiTitle: String(p.title || '').trim(),
        extract: String(p.extract || '').trim(),
        rankIndex: Number(p.index) || 99
      }))
  } catch {
    return []
  }
}

const searchWikidataEntities = async (query) => {
  if (!query) return []
  const params = new URLSearchParams({
    action: 'wbsearchentities',
    search: query,
    language: 'en',
    uselang: 'en',
    type: 'item',
    limit: '5',
    format: 'json'
  })

  try {
    const res = await fetch(`${WIKIDATA_API_URL}?${params.toString()}`, {
      method: 'GET',
      headers: WIKIMEDIA_HEADERS,
      signal: AbortSignal.timeout(4500)
    })
    if (!res.ok) return []
    const body = await res.json()
    return (body?.search || [])
      .filter(item => item?.id)
      .map((item, idx) => ({
        qid: item.id,
        label: String(item.label || '').trim(),
        description: String(item.description || '').trim(),
        rankIndex: idx + 1
      }))
  } catch {
    return []
  }
}

const fetchWikidataEntitiesBatch = async (qids = []) => {
  const uniqueIds = [...new Set(qids.filter(Boolean))].slice(0, 8)
  if (!uniqueIds.length) return {}

  const params = new URLSearchParams({
    action: 'wbgetentities',
    ids: uniqueIds.join('|'),
    props: 'labels|descriptions|aliases|claims|sitelinks',
    languages: 'en',
    sitefilter: 'enwiki',
    format: 'json'
  })

  try {
    const res = await fetch(`${WIKIDATA_API_URL}?${params.toString()}`, {
      method: 'GET',
      headers: WIKIMEDIA_HEADERS,
      signal: AbortSignal.timeout(4800)
    })
    if (!res.ok) return {}
    const body = await res.json()
    return body?.entities || {}
  } catch {
    return {}
  }
}

const scoreWikidataCandidate = ({
  entity,
  wikiMeta,
  targetNamesNorm,
  targetCompactSet,
  isSingleWordQuery = false,
  domainHint = '',
  handleHints = {},
  nicheKeywords = []
}) => {
  if (!entity || entity.missing !== undefined) return null

  const label = String(entity.labels?.en?.value || wikiMeta?.wikiTitle || '').trim()
  const description = String(entity.descriptions?.en?.value || '').trim()
  const enwikiTitle = String(entity.sitelinks?.enwiki?.title || wikiMeta?.wikiTitle || '').trim()
  const extract = String(wikiMeta?.extract || '').trim()
  const combinedBio = `${description} ${extract}`.trim()

  const { handles, linkInBioUrl, instanceOfIds } = extractClaimsFromEntity(entity)

  // Reject disambiguation pages (Q4167410) and blatantly non-media/non-person/non-brand entities
  if (instanceOfIds.includes('Q4167410')) return null
  if (NON_SOURCE_DESCRIPTION_REGEX.test(combinedBio)) return null

  const socialPlatformsFound = ['x', 'instagram', 'tiktok', 'facebook', 'youtube'].filter(p => Boolean(handles[p]))
  const hasAnySignal = socialPlatformsFound.length > 0 || Boolean(handles.domain) || Boolean(linkInBioUrl)
  if (!hasAnySignal) return null

  const rawAliases = (entity.aliases?.en || []).map(a => a?.value).filter(Boolean)
  const candidateNamesNorm = [
    normalizeMatchText(label),
    normalizeMatchText(stripWikiDisambiguator(enwikiTitle)),
    ...rawAliases.map(normalizeMatchText)
  ].filter(Boolean)

  const candidateCompact = new Set(candidateNamesNorm.map(n => n.replace(/^the\s+/, '').replace(/\s+/g, '')))

  let score = 0
  let exactNameMatched = false

  // 1. Name & alias matching
  const primaryNorm = candidateNamesNorm[0] || ''
  const wikiCleanNorm = normalizeMatchText(stripWikiDisambiguator(enwikiTitle))

  if (
    targetNamesNorm.includes(primaryNorm) ||
    (wikiCleanNorm && targetNamesNorm.includes(wikiCleanNorm))
  ) {
    score += 40
    exactNameMatched = true
  } else if (candidateNamesNorm.some(cn => targetNamesNorm.includes(cn))) {
    score += 32
    exactNameMatched = true
  } else if ([...targetCompactSet].some(tc => tc.length >= 4 && candidateCompact.has(tc))) {
    score += 30
    exactNameMatched = true
  } else {
    // Check strong multi-token containment
    const tokenMatch = targetNamesNorm.some(t => {
      if (t.length < 5) return false
      return candidateNamesNorm.some(cn => cn.length >= 5 && (cn.includes(t) || t.includes(cn)))
    })
    if (tokenMatch) {
      score += 14
    } else {
      score -= 25
    }
  }

  // 2. Domain & Handle Hint Corroboration
  const cleanHintDomain = cleanSimpleDomain(domainHint)
  let corroboratedByHint = false
  if (cleanHintDomain && handles.domain && cleanHintDomain === handles.domain) {
    score += 60
    corroboratedByHint = true
  }

  for (const plat of ['x', 'instagram', 'tiktok', 'facebook', 'youtube']) {
    const hintVal = String(handleHints?.[plat] || '').trim().replace(/^@+/, '').toLowerCase()
    const claimVal = String(handles[plat] || '').toLowerCase()
    if (hintVal && claimVal && hintVal === claimVal) {
      score += 45
      corroboratedByHint = true
      break
    }
  }

  // 3. Notability signal: English Wikipedia article presence
  // Prevents obscure 1-word local businesses on Wikidata (without an enwiki article) from hijacking major brand names like "Complex" or "Vibe"
  if (enwikiTitle) {
    score += 22
  } else if (isSingleWordQuery && !corroboratedByHint) {
    return null
  }

  // 4. Social claim density (real creators, podcasts, outlets, and brands have social claims)
  if (socialPlatformsFound.length > 0) {
    score += 12 + Math.min(24, (socialPlatformsFound.length - 1) * 6)
  } else if (handles.domain) {
    score += 8
  }

  // 5. Wikipedia disambiguator & description context check
  let hasContextMatch = false
  if (enwikiTitle && POSITIVE_WIKI_PAREN_REGEX.test(enwikiTitle)) {
    score += 20
    hasContextMatch = true
  } else if (enwikiTitle && NEGATIVE_WIKI_PAREN_REGEX.test(enwikiTitle) && !corroboratedByHint) {
    score -= 35
  }

  if (POSITIVE_MEDIA_CREATOR_REGEX.test(combinedBio)) {
    score += 18
    hasContextMatch = true
  }

  if (Array.isArray(nicheKeywords) && nicheKeywords.length > 0) {
    const lowerBio = combinedBio.toLowerCase()
    const hitNicheKw = nicheKeywords.some(kw => {
      const k = String(kw || '').trim().toLowerCase()
      return k.length >= 3 && lowerBio.includes(k)
    })
    if (hitNicheKw) {
      score += 14
      hasContextMatch = true
    }
  }

  // Single-word queries without domain/handle hints must match media/creator/niche context
  if (isSingleWordQuery && !corroboratedByHint && !hasContextMatch) {
    return null
  }

  // Top Wikipedia search hit rank bonus
  if (wikiMeta?.rankIndex === 1) score += 6

  // Require high confidence so generic names don't latch onto unrelated entities
  const minRequired = corroboratedByHint ? 35 : (enwikiTitle ? (exactNameMatched ? 52 : 68) : 64)
  if (score < minRequired) return null

  const wikipediaUrl = enwikiTitle
    ? `https://en.wikipedia.org/wiki/${encodeURIComponent(enwikiTitle.replace(/\s+/g, '_'))}`
    : ''

  return {
    wikidataId: entity.id,
    wikipediaUrl,
    label: label || stripWikiDisambiguator(enwikiTitle),
    description: description || extract.slice(0, 220),
    aliases: rawAliases.slice(0, 10),
    handles,
    linkInBioUrl,
    score
  }
}

const CATEGORY_DISAMBIG_HINT = {
  publications: 'magazine website media',
  podcasts: 'podcast show',
  culture: 'YouTuber creator media',
  charts: 'chart analytics organization',
  cross_niche: 'YouTuber creator'
}

/**
 * Resolves social handles & official website domain for a source/creator/outlet
 * using free English Wikipedia Search + Wikidata structured claims.
 */
const resolveHandlesFromWikidata = async (
  entityName = '',
  { aliases = [], category = '', domainHint = '', handleHints = {}, nicheKeywords = [] } = {}
) => {
  const rawName = String(entityName || '').trim()
  if (!rawName || rawName.length < 2) {
    return { found: false, handles: {} }
  }

  const baseName = rawName.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim()
  const wordCount = normalizeMatchText(baseName).replace(/^the\s+/, '').split(/\s+/).filter(Boolean).length
  const isSingleWordQuery = wordCount <= 1

  const parenAliases = (rawName.match(/\(([^)]{2,32})\)/g) || [])
    .map(m => m.slice(1, -1).trim())
    .filter(Boolean)

  const allNames = [...new Set([baseName, rawName, ...parenAliases, ...(Array.isArray(aliases) ? aliases : [])])]
    .map(s => String(s || '').trim())
    .filter(Boolean)

  const cacheKey = `${normalizeMatchText(baseName)}|${category}|${cleanSimpleDomain(domainHint)}`
  const cached = memoryCache.get(cacheKey)
  if (cached && Date.now() - cached.ts < MEMORY_CACHE_TTL_MS) {
    return cached.value
  }

  const targetNamesNorm = [...new Set(
    allNames
      .flatMap(n => {
        const norm = normalizeMatchText(n)
        const noThe = norm.replace(/^the\s+/, '').trim()
        return [norm, noThe]
      })
      .filter(n => n.length >= 2)
  )]
  const targetCompactSet = new Set(targetNamesNorm.map(n => n.replace(/\s+/g, '')))

  // Run English Wikipedia search and Wikidata entity search in parallel.
  // For single-word names (e.g. "Complex", "Vibe", "Genius"), also run a disambiguated Wikipedia query!
  const searchQuery = baseName || rawName
  const disambigSuffix =
    (Array.isArray(nicheKeywords) && nicheKeywords[0]) ||
    CATEGORY_DISAMBIG_HINT[category] ||
    'magazine media YouTuber podcast'

  const [wikiHits, disambigWikiHits, wdHits] = await Promise.all([
    searchEnglishWikipedia(searchQuery),
    isSingleWordQuery ? searchEnglishWikipedia(`${searchQuery} ${disambigSuffix}`) : Promise.resolve([]),
    searchWikidataEntities(searchQuery)
  ])

  const wikiByQid = new Map()
  const candidateQids = []
  for (const hit of [...wikiHits, ...disambigWikiHits]) {
    if (!wikiByQid.has(hit.qid)) wikiByQid.set(hit.qid, hit)
    if (!candidateQids.includes(hit.qid)) candidateQids.push(hit.qid)
  }
  for (const hit of wdHits) {
    if (!candidateQids.includes(hit.qid)) candidateQids.push(hit.qid)
  }

  // If parenthetical stripped name found nothing and rawName differed, try first alias
  if (candidateQids.length === 0 && parenAliases[0]) {
    const retryWd = await searchWikidataEntities(parenAliases[0])
    for (const hit of retryWd) {
      if (!candidateQids.includes(hit.qid)) candidateQids.push(hit.qid)
    }
  }

  if (candidateQids.length === 0) {
    const miss = { found: false, handles: {} }
    if (memoryCache.size >= MEMORY_CACHE_MAX) {
      const oldestKey = memoryCache.keys().next().value
      memoryCache.delete(oldestKey)
    }
    memoryCache.set(cacheKey, { ts: Date.now(), value: miss })
    return miss
  }

  const entitiesMap = await fetchWikidataEntitiesBatch(candidateQids.slice(0, 8))
  const scoredCandidates = []

  for (const qid of candidateQids.slice(0, 8)) {
    const entity = entitiesMap[qid]
    const scored = scoreWikidataCandidate({
      entity,
      wikiMeta: wikiByQid.get(qid) || null,
      targetNamesNorm,
      targetCompactSet,
      isSingleWordQuery,
      domainHint,
      handleHints,
      nicheKeywords
    })
    if (scored) {
      scoredCandidates.push(scored)
    }
  }

  scoredCandidates.sort((a, b) => b.score - a.score)
  const winner = scoredCandidates[0] || null

  const result = winner
    ? { found: true, ...winner }
    : { found: false, handles: {} }

  if (memoryCache.size >= MEMORY_CACHE_MAX) {
    const oldestKey = memoryCache.keys().next().value
    memoryCache.delete(oldestKey)
  }
  memoryCache.set(cacheKey, { ts: Date.now(), value: result })

  return result
}

module.exports = {
  resolveHandlesFromWikidata,
  extractClaimsFromEntity
}
