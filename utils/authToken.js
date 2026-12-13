const crypto = require('crypto')

const DEFAULT_TTL_SEC = 60 * 60 * 24 * 7 // 7 days (matches session cookie maxAge)

const getSecret = () => process.env.SESSION_SECRET || 'change_me_social_ai'

const base64UrlEncode = (input) =>
  Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')

const base64UrlDecode = (str) => {
  const normalized = String(str || '').replace(/-/g, '+').replace(/_/g, '/')
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4))
  return Buffer.from(normalized + pad, 'base64').toString('utf8')
}

const signAuthToken = (userPayload, ttlSec = DEFAULT_TTL_SEC) => {
  if (!userPayload || !userPayload.id) return ''
  const nowSec = Math.floor(Date.now() / 1000)
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const claims = {
    id: String(userPayload.id),
    name: userPayload.name || userPayload.username || '',
    username: userPayload.username || '',
    role: userPayload.role || 'creator',
    email: userPayload.email || '',
    authProvider: userPayload.authProvider || 'local',
    avatarUrl: userPayload.avatarUrl || '',
    planId: userPayload.planId || 'free',
    iat: nowSec,
    exp: nowSec + ttlSec
  }
  const body = base64UrlEncode(JSON.stringify(claims))
  const data = `${header}.${body}`
  const sig = crypto
    .createHmac('sha256', getSecret())
    .update(data)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
  return `${data}.${sig}`
}

const verifyAuthToken = (token) => {
  if (!token || typeof token !== 'string') return null
  const parts = token.trim().split('.')
  if (parts.length !== 3) return null

  const [header, body, sig] = parts
  const data = `${header}.${body}`
  const expectedSig = crypto
    .createHmac('sha256', getSecret())
    .update(data)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')

  const sigBuf = Buffer.from(sig)
  const expBuf = Buffer.from(expectedSig)
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null
  }

  try {
    const claims = JSON.parse(base64UrlDecode(body))
    if (!claims || !claims.id) return null
    if (claims.exp && Math.floor(Date.now() / 1000) > Number(claims.exp)) {
      return null
    }
    return claims
  } catch {
    return null
  }
}

const extractTokenFromRequest = (req) => {
  const authHeader = req.headers?.authorization || req.headers?.Authorization || ''
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim()
    if (token) return token
  }
  if (req.query && typeof req.query.token === 'string' && req.query.token.trim()) {
    return req.query.token.trim()
  }
  return ''
}

module.exports = {
  signAuthToken,
  verifyAuthToken,
  extractTokenFromRequest
}
