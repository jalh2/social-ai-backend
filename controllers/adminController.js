const crypto = require('crypto')
const mongoose = require('mongoose')
const User = require('../models/userModel')
const NicheProfile = require('../models/nicheProfileModel')
const TrackedSource = require('../models/trackedSourceModel')
const StoryProject = require('../models/storyProjectModel')
const Script = require('../models/scriptModel')
const ViralScript = require('../models/viralScriptModel')
const DownloadedClip = require('../models/downloadedClipModel')
const CreatorKit = require('../models/creatorKitModel')
const UsageEvent = require('../models/usageEventModel')
const UsageRecord = require('../models/usageRecordModel')
const VerifiedAccount = require('../models/verifiedAccountModel')
const { PLANS, getPlanById, USAGE_LIMITS_ENFORCED } = require('../config/plans')
const { getCurrentPeriodKey } = require('../middleware/usageGuard')
const { FEATURE_LABELS, getUsageSummary } = require('../services/usageTrackerService')
const { isApifyConfigured, getActorId, resolveApifyTokenInfo } = require('../utils/apifyClient')
const { resolveProvider } = require('../utils/llmClient')
const { getMediaToolsStatus } = require('../adapters/mediaDownloader')
const { signAuthToken } = require('../utils/authToken')

const getAdminPanelCredentials = () => ({
  username: String(process.env.ADMIN_PANEL_USERNAME || 'admin').trim().toLowerCase(),
  password: String(process.env.ADMIN_PANEL_PASSWORD || '9642')
})

const safeEqual = (a, b) => {
  const hashA = crypto.createHash('sha256').update(String(a)).digest()
  const hashB = crypto.createHash('sha256').update(String(b)).digest()
  return crypto.timingSafeEqual(hashA, hashB)
}

const adminLogin = async (req, res) => {
  const { username = 'admin', password = '' } = req.body || {}
  const expected = getAdminPanelCredentials()
  const normalizedUsername = String(username || 'admin').trim().toLowerCase()
  const providedPassword = String(password || '')

  if (!providedPassword) {
    return res.status(400).json({ message: 'Password is required.' })
  }

  if (normalizedUsername !== expected.username || !safeEqual(providedPassword, expected.password)) {
    return res.status(401).json({ message: 'Invalid admin password.' })
  }

  const adminUser = {
    id: 'admin-panel',
    name: 'Admin',
    username: expected.username,
    role: 'admin',
    email: 'admin@socialai.local',
    authProvider: 'admin-panel',
    planId: 'pro'
  }

  const token = signAuthToken(adminUser)
  return res.json({
    authenticated: true,
    token,
    admin: {
      username: adminUser.username,
      name: adminUser.name,
      role: adminUser.role
    }
  })
}

const getAdminSession = async (req, res) => {
  const expected = getAdminPanelCredentials()
  return res.json({
    authenticated: true,
    admin: {
      username: req.adminUser?.username || expected.username,
      name: req.adminUser?.name || 'Admin',
      role: 'admin'
    }
  })
}

const getStartOfCurrentUtcMonth = (date = new Date()) =>
  new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1, 0, 0, 0))

const maskKeyStatus = (raw = '') => {
  const val = String(raw || '').trim()
  if (!val) return { configured: false, preview: 'Not configured' }
  if (val.length <= 8) return { configured: true, preview: '••••' }
  return { configured: true, preview: `${val.slice(0, 4)}••••${val.slice(-4)}` }
}

const maxIsoDate = (...dates) => {
  let maxMs = 0
  for (const d of dates) {
    if (!d) continue
    const ms = new Date(d).getTime()
    if (Number.isFinite(ms) && ms > maxMs) maxMs = ms
  }
  return maxMs > 0 ? new Date(maxMs).toISOString() : null
}

const buildIntegrationsReport = ({ usage }) => {
  const llm = resolveProvider()
  const apifyTokenInfo = resolveApifyTokenInfo()
  const mediaTools = getMediaToolsStatus()
  const apifyBilling = usage?.apifyBilling || null
  const runHealth = usage?.apifyRunHealth || {
    succeededRuns: 0,
    succeededUsd: 0,
    timedOutRuns: 0,
    timedOutUsd: 0,
    failedRuns: 0,
    failedUsd: 0
  }

  const totalApifyRuns =
    (runHealth.succeededRuns || 0) + (runHealth.timedOutRuns || 0) + (runHealth.failedRuns || 0)
  const apifySuccessRate = totalApifyRuns > 0
    ? Math.round(((runHealth.succeededRuns || 0) / totalApifyRuns) * 100)
    : 100

  const geminiKey = maskKeyStatus(process.env.GEMINI_API_KEY)
  const openaiKey = maskKeyStatus(process.env.OPENAI_API_KEY)
  const hfKey = maskKeyStatus(process.env.HF_TOKEN)
  const googleClient = maskKeyStatus(process.env.GOOGLE_CLIENT_ID)
  const apifyKey = maskKeyStatus(apifyTokenInfo.token)
  const twitterCookies = maskKeyStatus(process.env.TWITTER_COOKIES)
  const ytdlpCookies = maskKeyStatus(process.env.YTDLP_COOKIES_BASE64 || process.env.YTDLP_COOKIES_FILE)
  const ytdlpProxy = maskKeyStatus(process.env.YTDLP_PROXY)

  return {
    apify: {
      configured: isApifyConfigured(),
      envKey: apifyTokenInfo.envKey || 'APIFY_API_TOKEN',
      keyPreview: apifyKey.preview,
      billing: apifyBilling,
      runHealth,
      successRatePct: apifySuccessRate,
      actors: {
        instagram: getActorId('instagram'),
        tiktok: getActorId('tiktok'),
        x: getActorId('x'),
        youtube: getActorId('youtube'),
        facebook: getActorId('facebook'),
        youtubeDownloader: process.env.APIFY_YOUTUBE_DOWNLOADER_ACTOR || 'marielise.dev/youtube-video-downloader'
      }
    },
    llm: {
      activeProvider: llm.provider || null,
      activeModel: llm.model || null,
      configured: Boolean(llm.provider && llm.apiKey),
      gemini: {
        configured: geminiKey.configured,
        keyPreview: geminiKey.preview,
        model: process.env.GEMINI_MODEL || 'gemini-2.5-flash'
      },
      openai: {
        configured: openaiKey.configured,
        keyPreview: openaiKey.preview,
        model: process.env.OPENAI_MODEL || 'gpt-4o-mini'
      }
    },
    imageAi: {
      hfConfigured: hfKey.configured,
      keyPreview: hfKey.preview,
      model: process.env.HF_IMAGE_MODEL || 'black-forest-labs/FLUX.1-schnell',
      provider: process.env.HF_IMAGE_PROVIDER || 'hf-inference',
      geminiVisionConfigured: geminiKey.configured
    },
    socialAndAuth: {
      googleOAuthConfigured: googleClient.configured,
      googleClientPreview: googleClient.preview,
      twitterCookiesConfigured: twitterCookies.configured,
      rsshubEnabled: String(process.env.RSSHUB_ENABLED || '').toLowerCase() === 'true',
      rsshubUrl: process.env.RSSHUB_URL || '',
      ytdlpCookiesConfigured: ytdlpCookies.configured,
      ytdlpProxyConfigured: ytdlpProxy.configured
    },
    mediaPipeline: {
      ytDlpReady: mediaTools.ytDlpReady,
      ytDlpVersion: mediaTools.ytDlpVersion,
      ytDlpRunner: mediaTools.ytDlpRunner,
      ffmpegReady: mediaTools.ffmpegReady
    },
    runtime: {
      mongoConnected: mongoose.connection.readyState === 1,
      nodeVersion: process.version,
      platform: process.platform,
      uptimeSec: Math.round(process.uptime()),
      quotaEnforcementEnabled: USAGE_LIMITS_ENFORCED,
      autoLoginAdmin: process.env.AUTO_LOGIN_ADMIN === 'true',
      render: process.env.RENDER_SERVICE_ID
        ? {
            serviceId: process.env.RENDER_SERVICE_ID,
            serviceName: process.env.RENDER_SERVICE_NAME || '',
            externalUrl: process.env.RENDER_EXTERNAL_URL || '',
            gitCommit: (process.env.RENDER_GIT_COMMIT || '').slice(0, 7)
          }
        : null
    }
  }
}

const buildDailySpendSeries = async (daysCount = 14) => {
  const safeDays = Math.min(60, Math.max(7, Number(daysCount) || 14))
  const start = new Date()
  start.setUTCHours(0, 0, 0, 0)
  start.setUTCDate(start.getUTCDate() - (safeDays - 1))

  const rows = await UsageEvent.aggregate([
    { $match: { createdAt: { $gte: start } } },
    {
      $group: {
        _id: {
          day: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
          category: '$category'
        },
        usd: { $sum: '$estimatedCostUsd' },
        calls: { $sum: 1 },
        tokens: { $sum: { $add: ['$inputTokens', '$outputTokens'] } },
        items: { $sum: '$itemCount' }
      }
    }
  ])

  const byDay = new Map()
  for (let i = 0; i < safeDays; i += 1) {
    const d = new Date(start.getTime() + i * 24 * 3600 * 1000)
    const key = d.toISOString().slice(0, 10)
    byDay.set(key, {
      date: key,
      label: d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }),
      apifyUsd: 0,
      aiUsd: 0,
      totalUsd: 0,
      apifyCalls: 0,
      aiCalls: 0,
      totalCalls: 0,
      tokens: 0,
      items: 0
    })
  }

  for (const r of rows) {
    const bucket = byDay.get(r._id?.day)
    if (!bucket) continue
    const usd = Number(r.usd || 0)
    const calls = Number(r.calls || 0)
    if (r._id?.category === 'apify') {
      bucket.apifyUsd = Number((bucket.apifyUsd + usd).toFixed(4))
      bucket.apifyCalls += calls
    } else {
      bucket.aiUsd = Number((bucket.aiUsd + usd).toFixed(4))
      bucket.aiCalls += calls
    }
    bucket.totalUsd = Number((bucket.apifyUsd + bucket.aiUsd).toFixed(4))
    bucket.totalCalls = bucket.apifyCalls + bucket.aiCalls
    bucket.tokens += Number(r.tokens || 0)
    bucket.items += Number(r.items || 0)
  }

  return Array.from(byDay.values())
}

const getAdminOverview = async (req, res) => {
  const days = req.query.days || 'cycle'
  const forceRefresh = req.query.refresh === 'true' || req.query.refresh === '1'
  const monthStart = getStartOfCurrentUtcMonth()
  const periodKey = getCurrentPeriodKey()

  const [
    users,
    usage,
    dailySeries,
    niches,
    sourceStats,
    storyStats,
    cycleStoryStats,
    scriptStats,
    cycleScriptStats,
    viralStats,
    cycleViralStats,
    clipStats,
    cycleClipStats,
    creatorKits,
    usageRecords,
    userEventStats,
    recentEventsFull,
    verifiedRegistryCount,
    totalTrackedSources,
    verifiedSourcesCount
  ] = await Promise.all([
    User.find({}, '-password').sort({ createdAt: -1 }).lean(),
    getUsageSummary({ days, forceRefresh }),
    buildDailySpendSeries(14),
    NicheProfile.find({}).select('_id userId name slug isBuiltIn isActive createdAt updatedAt').lean(),
    TrackedSource.aggregate([
      {
        $group: {
          _id: '$userId',
          total: { $sum: 1 },
          active: { $sum: { $cond: [{ $ne: ['$isActive', false] }, 1, 0] } }
        }
      }
    ]),
    StoryProject.aggregate([
      {
        $group: {
          _id: '$userId',
          stories: { $sum: 1 },
          collectedItems: { $sum: { $size: { $ifNull: ['$items', []] } } },
          lastStoryAt: { $max: '$updatedAt' }
        }
      }
    ]),
    StoryProject.aggregate([
      { $match: { createdAt: { $gte: monthStart } } },
      { $group: { _id: '$userId', count: { $sum: 1 } } }
    ]),
    Script.aggregate([
      {
        $group: {
          _id: '$userId',
          scripts: { $sum: 1 },
          longForm: { $sum: { $cond: [{ $ne: ['$format', 'shorts'] }, 1, 0] } },
          shortForm: { $sum: { $cond: [{ $eq: ['$format', 'shorts'] }, 1, 0] } },
          models: { $addToSet: '$modelUsed' },
          lastScriptAt: { $max: '$updatedAt' }
        }
      }
    ]),
    Script.aggregate([
      { $match: { createdAt: { $gte: monthStart } } },
      { $group: { _id: '$userId', count: { $sum: 1 } } }
    ]),
    ViralScript.aggregate([
      {
        $group: {
          _id: '$userId',
          total: { $sum: 1 },
          generated: { $sum: { $cond: [{ $eq: ['$status', 'generated'] }, 1, 0] } },
          lastViralAt: { $max: '$updatedAt' }
        }
      }
    ]),
    ViralScript.aggregate([
      { $match: { createdAt: { $gte: monthStart } } },
      { $group: { _id: '$userId', count: { $sum: 1 } } }
    ]),
    DownloadedClip.aggregate([
      {
        $group: {
          _id: '$userId',
          total: { $sum: 1 },
          ready: { $sum: { $cond: [{ $eq: ['$status', 'ready'] }, 1, 0] } },
          failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } },
          videos: { $sum: { $cond: [{ $ne: ['$assetKind', 'image'] }, 1, 0] } },
          images: { $sum: { $cond: [{ $eq: ['$assetKind', 'image'] }, 1, 0] } },
          totalBytes: { $sum: { $ifNull: ['$fileSizeBytes', 0] } },
          lastClipAt: { $max: '$updatedAt' }
        }
      }
    ]),
    DownloadedClip.aggregate([
      { $match: { createdAt: { $gte: monthStart } } },
      { $group: { _id: '$userId', count: { $sum: 1 } } }
    ]),
    CreatorKit.find({}).select('userId headshots savedStyles updatedAt').lean(),
    UsageRecord.find({ periodKey }).lean(),
    UsageEvent.aggregate([
      { $match: { userId: { $ne: null } } },
      {
        $group: {
          _id: '$userId',
          calls: { $sum: 1 },
          usd: { $sum: '$estimatedCostUsd' },
          tokens: { $sum: { $add: ['$inputTokens', '$outputTokens'] } }
        }
      }
    ]),
    UsageEvent.find({})
      .sort({ createdAt: -1 })
      .limit(35)
      .lean(),
    VerifiedAccount.countDocuments().catch(() => 0),
    TrackedSource.countDocuments().catch(() => 0),
    TrackedSource.countDocuments({
      $or: [
        { 'handleStatus.x': 'verified' },
        { 'handleStatus.instagram': 'verified' },
        { 'handleStatus.tiktok': 'verified' },
        { 'handleStatus.youtube': 'verified' },
        { 'handleStatus.facebook': 'verified' }
      ]
    }).catch(() => 0)
  ])

  const toMap = (arr) => {
    const m = new Map()
    for (const item of arr || []) {
      m.set(item._id ? String(item._id) : 'shared', item)
    }
    return m
  }

  const sourceMap = toMap(sourceStats)
  const storyMap = toMap(storyStats)
  const cycleStoryMap = toMap(cycleStoryStats)
  const scriptMap = toMap(scriptStats)
  const cycleScriptMap = toMap(cycleScriptStats)
  const viralMap = toMap(viralStats)
  const cycleViralMap = toMap(cycleViralStats)
  const clipMap = toMap(clipStats)
  const cycleClipMap = toMap(cycleClipStats)
  const userEventMap = toMap(userEventStats)

  const kitMap = new Map()
  for (const k of creatorKits || []) {
    kitMap.set(String(k.userId), {
      headshotsCount: Array.isArray(k.headshots) ? k.headshots.length : 0,
      savedStylesCount: Array.isArray(k.savedStyles) ? k.savedStyles.length : 0,
      updatedAt: k.updatedAt
    })
  }

  const recordMap = new Map()
  for (const r of usageRecords || []) {
    recordMap.set(String(r.userId), r.metrics || {})
  }

  const sharedSourcesCount = sourceMap.get('shared')?.total || 0
  const sharedNiches = (niches || []).filter(n => !n.userId)

  // Compute total workspace activity units across users to estimate proportional AI/Apify share when UsageEvent.userId is null
  const rawActivityWeights = new Map()
  let totalActivityWeight = 0
  for (const u of users) {
    const uid = String(u._id)
    const st = storyMap.get(uid)?.stories || 0
    const sc = scriptMap.get(uid)?.scripts || 0
    const vi = viralMap.get(uid)?.total || 0
    const cl = clipMap.get(uid)?.total || 0
    const weight = st * 3 + sc * 2 + vi * 2 + cl * 1
    rawActivityWeights.set(uid, weight)
    totalActivityWeight += weight
  }

  const accounts = users.map(u => {
    const uid = String(u._id)
    const planId = u.subscription?.planId || 'free'
    const plan = getPlanById(planId)
    const userNiches = (niches || []).filter(n => n.userId && String(n.userId) === uid)
    const src = sourceMap.get(uid) || { total: 0, active: 0 }
    const st = storyMap.get(uid) || { stories: 0, collectedItems: 0, lastStoryAt: null }
    const sc = scriptMap.get(uid) || { scripts: 0, longForm: 0, shortForm: 0, models: [], lastScriptAt: null }
    const vi = viralMap.get(uid) || { total: 0, generated: 0, lastViralAt: null }
    const cl = clipMap.get(uid) || { total: 0, ready: 0, failed: 0, videos: 0, images: 0, totalBytes: 0, lastClipAt: null }
    const kit = kitMap.get(uid) || { headshotsCount: 0, savedStylesCount: 0, updatedAt: null }
    const rec = recordMap.get(uid) || {}
    const directEv = userEventMap.get(uid) || null

    const cycleUsage = {
      niches: userNiches.length,
      apifyCrawls: Math.max(Number(rec.apifyCrawls || 0), Number(cycleStoryMap.get(uid)?.count || 0)),
      scriptGenerations: Math.max(Number(rec.scriptGenerations || 0), Number(cycleScriptMap.get(uid)?.count || 0)),
      viralAnalyses: Math.max(Number(rec.viralAnalyses || 0), Number(cycleViralMap.get(uid)?.count || 0)),
      thumbnailGenerations: Number(rec.thumbnailGenerations || 0),
      clipDownloads: Math.max(Number(rec.clipDownloads || 0), Number(cycleClipMap.get(uid)?.count || 0))
    }

    const weight = rawActivityWeights.get(uid) || 0
    const activitySharePct = totalActivityWeight > 0
      ? Math.round((weight / totalActivityWeight) * 100)
      : 0
    const estimatedSpendShareUsd = directEv
      ? Number((directEv.usd || 0).toFixed(4))
      : totalActivityWeight > 0
        ? Number(((usage?.totalEstimatedUsd || 0) * (weight / totalActivityWeight)).toFixed(4))
        : 0

    const lastActiveAt = maxIsoDate(
      u.updatedAt,
      u.createdAt,
      st.lastStoryAt,
      sc.lastScriptAt,
      vi.lastViralAt,
      cl.lastClipAt,
      kit.updatedAt
    )

    return {
      id: uid,
      name: u.name || u.username || 'Unnamed User',
      username: u.username,
      email: u.email || '',
      role: u.role || 'creator',
      isActive: u.isActive !== false,
      authProvider: u.authProvider || 'local',
      emailVerified: Boolean(u.emailVerified),
      avatarUrl: u.avatarUrl || '',
      createdAt: u.createdAt,
      updatedAt: u.updatedAt,
      lastActiveAt,
      plan: {
        id: plan.id,
        name: plan.name,
        monthlyPriceUsd: plan.monthlyPriceUsd,
        limits: plan.limits
      },
      subscription: {
        planId,
        status: u.subscription?.status || 'active',
        billingProvider: u.subscription?.billingProvider || 'none',
        externalCustomerId: u.subscription?.externalCustomerId || '',
        cancelAtPeriodEnd: Boolean(u.subscription?.cancelAtPeriodEnd)
      },
      workspace: {
        ownedNichesCount: userNiches.length,
        sharedNichesCount: sharedNiches.length,
        niches: userNiches.map(n => ({ id: String(n._id), name: n.name, slug: n.slug })),
        ownedSourcesCount: src.total,
        sharedSourcesCount,
        storiesCount: st.stories,
        collectedItemsCount: st.collectedItems,
        scriptsCount: sc.scripts,
        longFormScriptsCount: sc.longForm,
        shortFormScriptsCount: sc.shortForm,
        modelsUsed: (sc.models || []).filter(Boolean),
        viralScriptsCount: vi.total,
        viralGeneratedCount: vi.generated,
        clipsCount: cl.total,
        readyClipsCount: cl.ready,
        failedClipsCount: cl.failed,
        clipStorageBytes: cl.totalBytes,
        headshotsCount: kit.headshotsCount,
        savedStylesCount: kit.savedStylesCount
      },
      cycleUsage,
      planLimits: plan.limits,
      usageAttribution: {
        directCalls: directEv?.calls || 0,
        directUsd: directEv ? Number((directEv.usd || 0).toFixed(4)) : null,
        activitySharePct,
        estimatedSpendShareUsd
      }
    }
  })

  const totalStories = accounts.reduce((sum, a) => sum + a.workspace.storiesCount, 0)
  const totalScripts = accounts.reduce((sum, a) => sum + a.workspace.scriptsCount, 0)
  const totalViralScripts = accounts.reduce((sum, a) => sum + a.workspace.viralScriptsCount, 0)
  const totalClips = accounts.reduce((sum, a) => sum + a.workspace.clipsCount, 0)
  const totalReadyClips = accounts.reduce((sum, a) => sum + a.workspace.readyClipsCount, 0)
  const totalClipBytes = accounts.reduce((sum, a) => sum + a.workspace.clipStorageBytes, 0)

  const integrations = buildIntegrationsReport({ usage })

  return res.json({
    generatedAt: new Date().toISOString(),
    periodKey,
    kpis: {
      totalAccounts: accounts.length,
      activeAccounts: accounts.filter(a => a.isActive).length,
      suspendedAccounts: accounts.filter(a => !a.isActive).length,
      adminAccounts: accounts.filter(a => a.role === 'admin').length,
      creatorAccounts: accounts.filter(a => a.role !== 'admin').length,
      googleAccounts: accounts.filter(a => a.authProvider === 'google').length,
      localAccounts: accounts.filter(a => a.authProvider !== 'google').length,
      planBreakdown: {
        free: accounts.filter(a => a.plan.id === 'free').length,
        creator: accounts.filter(a => a.plan.id === 'creator').length,
        pro: accounts.filter(a => a.plan.id === 'pro').length
      },
      mrrEstimateUsd: accounts.reduce(
        (sum, a) => sum + (a.isActive ? Number(a.plan.monthlyPriceUsd || 0) : 0),
        0
      ),
      totalNiches: niches.length,
      totalTrackedSources,
      verifiedSourcesCount,
      verifiedRegistryCount,
      totalStories,
      totalScripts,
      totalViralScripts,
      totalClips,
      totalReadyClips,
      totalClipBytes
    },
    accounts,
    availablePlans: Object.values(PLANS),
    usage: {
      ...usage,
      dailySeries,
      recentEvents: recentEventsFull.map(ev => ({
        _id: ev._id,
        userId: ev.userId || null,
        category: ev.category,
        feature: ev.feature,
        label: FEATURE_LABELS[ev.feature] || ev.feature,
        provider: ev.provider,
        model: ev.model || '',
        apifyRunId: ev.apifyRunId || '',
        runStatus: ev.runStatus || '',
        inputTokens: ev.inputTokens || 0,
        outputTokens: ev.outputTokens || 0,
        imageCount: ev.imageCount || 0,
        itemCount: ev.itemCount || 0,
        estimatedCostUsd: Number((ev.estimatedCostUsd || 0).toFixed(4)),
        isEstimate: Boolean(ev.isEstimate),
        createdAt: ev.createdAt
      }))
    },
    integrations
  })
}

const getAdminAccountDetail = async (req, res) => {
  const { id } = req.params
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ message: 'Invalid account ID.' })
  }

  const user = await User.findById(id, '-password').lean()
  if (!user) {
    return res.status(404).json({ message: 'Account not found.' })
  }

  const [niches, sourcesCount, recentStories, recentScripts, recentViralScripts, recentClips, creatorKit] =
    await Promise.all([
      NicheProfile.find({ $or: [{ userId: user._id }, { userId: null }] })
        .select('userId name slug description isBuiltIn isActive createdAt')
        .sort({ createdAt: -1 })
        .lean(),
      TrackedSource.countDocuments({ userId: user._id }),
      StoryProject.find({ userId: user._id })
        .select('topicPrompt platforms timeWindowHours items adapterStatus createdAt updatedAt')
        .sort({ createdAt: -1 })
        .limit(10)
        .lean(),
      Script.find({ userId: user._id })
        .select('title format contentFormat providerUsed modelUsed version beats createdAt updatedAt')
        .sort({ createdAt: -1 })
        .limit(10)
        .lean(),
      ViralScript.find({ userId: user._id })
        .select('sourceItem status verdict providerUsed modelUsed variations createdAt updatedAt')
        .sort({ createdAt: -1 })
        .limit(10)
        .lean(),
      DownloadedClip.find({ userId: user._id })
        .select('title platform assetKind status fileSizeBytes sourceUrl error createdAt')
        .sort({ createdAt: -1 })
        .limit(12)
        .lean(),
      CreatorKit.findOne({ userId: user._id }).lean()
    ])

  const plan = getPlanById(user.subscription?.planId || 'free')

  return res.json({
    account: {
      id: String(user._id),
      name: user.name || user.username,
      username: user.username,
      email: user.email || '',
      role: user.role,
      isActive: user.isActive !== false,
      authProvider: user.authProvider || 'local',
      emailVerified: Boolean(user.emailVerified),
      avatarUrl: user.avatarUrl || '',
      subscription: user.subscription || { planId: 'free', status: 'active', billingProvider: 'none' },
      plan,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt
    },
    niches: niches.map(n => ({
      id: String(n._id),
      name: n.name,
      slug: n.slug,
      description: n.description || '',
      isShared: !n.userId,
      isBuiltIn: Boolean(n.isBuiltIn),
      isActive: n.isActive !== false
    })),
    ownedSourcesCount: sourcesCount,
    recentStories: recentStories.map(s => ({
      id: String(s._id),
      topicPrompt: s.topicPrompt,
      platforms: s.platforms || [],
      itemCount: Array.isArray(s.items) ? s.items.length : 0,
      selectedCount: Array.isArray(s.items) ? s.items.filter(i => i.selectedForScript).length : 0,
      createdAt: s.createdAt
    })),
    recentScripts: recentScripts.map(sc => ({
      id: String(sc._id),
      title: sc.title,
      format: sc.contentFormat || sc.format,
      providerUsed: sc.providerUsed || 'gemini',
      modelUsed: sc.modelUsed || '',
      beatCount: Array.isArray(sc.beats) ? sc.beats.length : 0,
      version: sc.version || 1,
      createdAt: sc.createdAt
    })),
    recentViralScripts: recentViralScripts.map(vs => ({
      id: String(vs._id),
      title: vs.sourceItem?.title || vs.sourceItem?.authorHandle || 'Viral Analysis',
      platform: vs.sourceItem?.platform || 'video',
      status: vs.status,
      verdict: vs.verdict,
      variationCount: Array.isArray(vs.variations) ? vs.variations.length : 0,
      modelUsed: vs.modelUsed || '',
      createdAt: vs.createdAt
    })),
    recentClips: recentClips.map(cl => ({
      id: String(cl._id),
      title: cl.title,
      platform: cl.platform,
      assetKind: cl.assetKind,
      status: cl.status,
      fileSizeBytes: cl.fileSizeBytes || 0,
      sourceUrl: cl.sourceUrl,
      error: cl.error || '',
      createdAt: cl.createdAt
    })),
    creatorKit: {
      headshotsCount: Array.isArray(creatorKit?.headshots) ? creatorKit.headshots.length : 0,
      savedStylesCount: Array.isArray(creatorKit?.savedStyles) ? creatorKit.savedStyles.length : 0
    }
  })
}

const updateAdminAccount = async (req, res) => {
  const { id } = req.params
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ message: 'Invalid account ID.' })
  }

  const user = await User.findById(id)
  if (!user) {
    return res.status(404).json({ message: 'Account not found.' })
  }

  const { name, role, isActive, planId, subscriptionStatus, emailVerified } = req.body || {}

  if (typeof name === 'string' && name.trim()) {
    user.name = name.trim().slice(0, 80)
  }
  if (role && ['admin', 'creator'].includes(role)) {
    user.role = role
  }
  if (typeof isActive === 'boolean') {
    user.isActive = isActive
  }
  if (typeof emailVerified === 'boolean') {
    user.emailVerified = emailVerified
  }

  if (!user.subscription) {
    user.subscription = { planId: 'free', status: 'active', billingProvider: 'none' }
  }
  if (planId && ['free', 'creator', 'pro'].includes(planId)) {
    user.subscription.planId = planId
  }
  if (subscriptionStatus && ['active', 'trialing', 'past_due', 'canceled'].includes(subscriptionStatus)) {
    user.subscription.status = subscriptionStatus
  }

  await user.save()

  return res.json({
    id: String(user._id),
    name: user.name || user.username,
    username: user.username,
    email: user.email || '',
    role: user.role,
    isActive: user.isActive,
    emailVerified: user.emailVerified,
    subscription: user.subscription
  })
}

const listAdminUsageEvents = async (req, res) => {
  const limit = Math.min(200, Math.max(10, Number(req.query.limit) || 80))
  const filter = {}
  if (req.query.provider && req.query.provider !== 'all') {
    filter.provider = String(req.query.provider).toLowerCase()
  }
  if (req.query.category && req.query.category !== 'all') {
    filter.category = String(req.query.category).toLowerCase()
  }

  const events = await UsageEvent.find(filter)
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean()

  return res.json(
    events.map(ev => ({
      _id: ev._id,
      userId: ev.userId || null,
      category: ev.category,
      feature: ev.feature,
      label: FEATURE_LABELS[ev.feature] || ev.feature,
      provider: ev.provider,
      model: ev.model || '',
      apifyRunId: ev.apifyRunId || '',
      runStatus: ev.runStatus || '',
      inputTokens: ev.inputTokens || 0,
      outputTokens: ev.outputTokens || 0,
      imageCount: ev.imageCount || 0,
      itemCount: ev.itemCount || 0,
      estimatedCostUsd: Number((ev.estimatedCostUsd || 0).toFixed(4)),
      isEstimate: Boolean(ev.isEstimate),
      createdAt: ev.createdAt
    }))
  )
}

module.exports = {
  adminLogin,
  getAdminSession,
  getAdminOverview,
  getAdminAccountDetail,
  updateAdminAccount,
  listAdminUsageEvents
}
