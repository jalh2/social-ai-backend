const { isApifyConfigured, getActorId, runActorSync } = require('../utils/apifyClient')

const DEFAULT_IG_SEARCH_ACTOR = 'apify/instagram-search-scraper'

const ALWAYS_PARODY_WORDS = [
  'fan page',
  'fanpage',
  'fan account',
  'fan club',
  'parody',
  'unofficial',
  'stan account',
  'tribute page',
  'meme page',
  'burner'
]

const CONTEXTUAL_DERIVATIVE_WORDS = [
  'updates',
  'daily',
  'backup',
  'archive',
  'clips',
  'highlights',
  'repost',
  'reposts',
  'fan'
]

const normalizeText = (str = '') =>
  String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

const compactAlphaNum = (str = '') => normalizeText(str).replace(/\s+/g, '')

const detectParodyOrDerivative = (entityName = '', candidateText = '') => {
  const entityNorm = ` ${normalizeText(entityName)} `
  const candNorm = ` ${normalizeText(candidateText)} `

  for (const phrase of ALWAYS_PARODY_WORDS) {
    if (candNorm.includes(` ${phrase} `) && !entityNorm.includes(` ${phrase} `)) {
      return { matched: true, term: phrase }
    }
  }

  for (const word of CONTEXTUAL_DERIVATIVE_WORDS) {
    if (candNorm.includes(` ${word} `) && !entityNorm.includes(` ${word} `)) {
      return { matched: true, term: word }
    }
  }

  return { matched: false, term: '' }
}

/**
 * Scores a social profile candidate using Turn 25's Anti-Parody Heuristic:
 *  +50 verified badge
 *  +30 exact display name or compact username match (+15 partial match)
 *  +35 bio/externalUrl mentions known official domain or verified sibling handle
 *  -45 anti-parody / fan-page / clips-page penalty
 *  -25 low-follower squatter penalty (< 50 followers on non-custom source)
 *  +0..35 logarithmic follower-count weight
 */
const scoreProfileCandidate = (
  profile = {},
  {
    entityName = '',
    aliases = [],
    knownDomain = '',
    verifiedSiblingHandles = {},
    isCustom = false
  } = {}
) => {
  const username = String(profile.username || '').trim().replace(/^@+/, '')
  const fullName = String(profile.fullName || '').trim()
  const bio = String(profile.bio || '').trim()
  const externalUrl = String(profile.externalUrl || '').trim()
  const verified = Boolean(profile.verified)
  const followersCount = Math.max(0, Number(profile.followersCount) || 0)

  const targetNames = [entityName, ...(Array.isArray(aliases) ? aliases : [])]
    .map(normalizeText)
    .filter(Boolean)
  const targetCompacts = new Set(
    targetNames
      .flatMap(t => [t.replace(/\s+/g, ''), t.replace(/^the\s+/, '').replace(/\s+/g, '')])
      .filter(t => t.length >= 2)
  )

  const fullNorm = normalizeText(fullName)
  const fullNoThe = fullNorm.replace(/^the\s+/, '').trim()
  const userCompact = compactAlphaNum(username)

  let score = 0
  let nameMatched = false

  if (verified) {
    score += 50
  }

  if (
    targetNames.includes(fullNorm) ||
    (fullNoThe && targetNames.includes(fullNoThe)) ||
    (userCompact && targetCompacts.has(userCompact))
  ) {
    score += 30
    nameMatched = true
  } else {
    const partialHit = targetNames.some(t => {
      const tc = t.replace(/^the\s+/, '').replace(/\s+/g, '')
      if (tc.length < 4) return false
      return (fullNorm && fullNorm.includes(t)) || (userCompact && userCompact.includes(tc))
    })
    if (partialHit) {
      score += 15
      nameMatched = true
    } else {
      // Check meaningful token overlap (tokens >= 4 chars)
      const entityTokens = (targetNames[0] || '').split(' ').filter(tok => tok.length >= 4)
      const hay = `${fullNorm} ${userCompact}`
      const sharedTokens = entityTokens.filter(tok => hay.includes(tok))
      if (sharedTokens.length > 0) {
        score += 10
        nameMatched = true
      } else if (targetNames.length > 0) {
        score -= 20
      }
    }
  }

  const bioAndLinkLower = `${bio} ${externalUrl}`.toLowerCase()
  const cleanDom = String(knownDomain || '').trim().toLowerCase().replace(/^www\./, '')
  if (cleanDom && cleanDom.length >= 4 && bioAndLinkLower.includes(cleanDom)) {
    score += 35
  } else {
    const siblingVals = Object.values(verifiedSiblingHandles || {})
      .map(v => String(v || '').trim().toLowerCase())
      .filter(v => v.length >= 4)
    if (siblingVals.some(sh => bioAndLinkLower.includes(sh))) {
      score += 25
    }
  }

  const parodyCheck = detectParodyOrDerivative(entityName, `${username} ${fullName} ${bio}`)
  if (parodyCheck.matched) {
    score -= 45
  }

  const isLowFollowerSquatter = !isCustom && !verified && followersCount > 0 && followersCount < 50
  if (isLowFollowerSquatter) {
    score -= 25
  }

  if (followersCount > 0) {
    score += Math.min(Math.log10(followersCount + 1) * 5, 35)
  }

  return {
    score: Number(score.toFixed(1)),
    nameMatched,
    isParodyOrFan: parodyCheck.matched,
    parodyTerm: parodyCheck.term,
    isLowFollowerSquatter
  }
}

/**
 * Evaluates whether an Apify-crawled feed belongs to a fan/parody account or a tiny squatter page.
 */
const isSuspectedSquatterOrParody = ({
  sourceName = '',
  isCustom = false,
  handle = '',
  displayName = '',
  bio = '',
  followersCount = 0,
  verified = false
} = {}) => {
  const evalRes = scoreProfileCandidate(
    {
      username: handle,
      fullName: displayName,
      bio,
      followersCount,
      verified
    },
    { entityName: sourceName, isCustom }
  )

  if (evalRes.isParodyOrFan && !verified) {
    return {
      suspect: true,
      reason: `Account appears to be a fan/parody/clips page (matched "${evalRes.parodyTerm}")`,
      score: evalRes.score
    }
  }

  if (!isCustom && !verified && followersCount > 0 && followersCount < 40 && evalRes.score < 20) {
    return {
      suspect: true,
      reason: `Account has only ${followersCount} followers and weak identity match (likely handle squatter)`,
      score: evalRes.score
    }
  }

  return {
    suspect: false,
    reason: '',
    score: evalRes.score
  }
}

const searchInstagramCandidate = async (entityName, context) => {
  const actorId = String(process.env.APIFY_IG_SEARCH_ACTOR || DEFAULT_IG_SEARCH_ACTOR).trim()
  const items = await runActorSync(
    actorId,
    {
      search: entityName,
      searchType: 'user',
      searchLimit: 5
    },
    { timeoutSecs: 25, maxItems: 5 }
  )

  const candidates = (items || [])
    .map(raw => ({
      username: String(raw.username || raw.ownerUsername || '').trim(),
      fullName: String(raw.fullName || raw.ownerFullName || '').trim(),
      bio: String(raw.biography || raw.bio || '').trim(),
      verified: Boolean(raw.verified || raw.isVerified),
      followersCount: Number(raw.followersCount || raw.subscribersCount || 0),
      externalUrl: String(raw.externalUrl || '').trim()
    }))
    .filter(c => c.username && /^[A-Za-z0-9._]{1,30}$/.test(c.username))

  return pickBestCandidate(candidates, context)
}

const searchXCandidate = async (entityName, context) => {
  const actorId = getActorId('x')
  const rawTweets = await runActorSync(
    actorId,
    {
      searchTerms: [entityName],
      maxItems: 8,
      sort: 'Top',
      tweetLanguage: 'en'
    },
    { timeoutSecs: 25, maxItems: 8 }
  )

  const byUser = new Map()
  for (const t of rawTweets || []) {
    const author = t?.author || {}
    const username = String(author.userName || author.screen_name || t?.username || '').trim()
    if (!username || !/^[A-Za-z0-9_]{1,15}$/.test(username)) continue
    const key = username.toLowerCase()
    if (!byUser.has(key)) {
      byUser.set(key, {
        username,
        fullName: String(author.name || '').trim(),
        bio: String(author.description || '').trim(),
        verified: Boolean(author.isBlueVerified || author.isVerified || author.verified),
        followersCount: Number(author.followers || author.followersCount || 0),
        externalUrl: String(author.url || '').trim()
      })
    }
  }

  return pickBestCandidate([...byUser.values()], context)
}

const searchTikTokCandidate = async (entityName, context) => {
  const actorId = getActorId('tiktok')
  const rawItems = await runActorSync(
    actorId,
    {
      searchQueries: [entityName],
      resultsPerPage: 6,
      shouldDownloadVideos: false,
      shouldDownloadCovers: false
    },
    { timeoutSecs: 25, maxItems: 6 }
  )

  const byUser = new Map()
  for (const item of rawItems || []) {
    const author = item?.authorMeta || item?.author || {}
    const username = String(author.name || author.uniqueId || '').trim()
    if (!username || !/^[A-Za-z0-9._]{2,24}$/.test(username)) continue
    const key = username.toLowerCase()
    if (!byUser.has(key)) {
      byUser.set(key, {
        username,
        fullName: String(author.nickName || author.nickname || '').trim(),
        bio: String(author.signature || '').trim(),
        verified: Boolean(author.verified),
        followersCount: Number(author.fans || author.followerCount || item?.authorStats?.followerCount || 0),
        externalUrl: String(author.bioLink?.link || '').trim()
      })
    }
  }

  return pickBestCandidate([...byUser.values()], context)
}

const pickBestCandidate = (candidates = [], context = {}) => {
  if (!candidates.length) return null

  const scored = candidates
    .map(cand => {
      const evalRes = scoreProfileCandidate(cand, context)
      return { ...cand, ...evalRes }
    })
    .filter(cand => !cand.isParodyOrFan && cand.nameMatched && cand.score >= 22)
    .sort((a, b) => b.score - a.score)

  return scored[0] || null
}

/**
 * Resolves missing social handles via live Apify user/top-post search + Anti-Parody scoring.
 * Intended strictly for targeted single-source Auto-Find / Auto-Verify or self-healing feed crawls.
 */
const resolveMissingHandlesViaApify = async (
  entityName = '',
  {
    platforms = ['instagram', 'x', 'tiktok'],
    aliases = [],
    knownDomain = '',
    verifiedSiblingHandles = {},
    isCustom = false
  } = {}
) => {
  const cleanEntity = String(entityName || '').replace(/\s*\([^)]*\)\s*/g, ' ').trim()
  if (!cleanEntity || !isApifyConfigured() || !Array.isArray(platforms) || !platforms.length) {
    return { handles: {}, followerCounts: {}, scores: {} }
  }

  const context = {
    entityName: cleanEntity,
    aliases,
    knownDomain,
    verifiedSiblingHandles,
    isCustom
  }

  const handles = {}
  const followerCounts = {}
  const scores = {}

  const tasks = platforms.map(async (plat) => {
    try {
      let winner = null
      if (plat === 'instagram') winner = await searchInstagramCandidate(cleanEntity, context)
      else if (plat === 'x') winner = await searchXCandidate(cleanEntity, context)
      else if (plat === 'tiktok') winner = await searchTikTokCandidate(cleanEntity, context)

      if (winner?.username) {
        handles[plat] = winner.username
        followerCounts[plat] = winner.followersCount || 0
        scores[plat] = winner.score
      }
    } catch {
      // Non-fatal: individual platform Apify search failed or timed out
    }
  })

  await Promise.allSettled(tasks)
  return { handles, followerCounts, scores }
}

module.exports = {
  scoreProfileCandidate,
  isSuspectedSquatterOrParody,
  resolveMissingHandlesViaApify
}
