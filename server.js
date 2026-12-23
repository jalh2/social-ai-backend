const fs = require('fs')
const path = require('path')
require('dotenv').config()
if (fs.existsSync('/etc/secrets/.env')) {
  require('dotenv').config({ path: '/etc/secrets/.env' })
}
const express = require('express')
const cors = require('cors')
const session = require('express-session')
const MongoStore = require('connect-mongo')
const connectDB = require('./config')
const userRoutes = require('./routes/userRoutes')
const nicheRoutes = require('./routes/nicheRoutes')
const sourceRoutes = require('./routes/sourceRoutes')
const storyRoutes = require('./routes/storyRoutes')
const scriptRoutes = require('./routes/scriptRoutes')
const viralScriptRoutes = require('./routes/viralScriptRoutes')
const clipRoutes = require('./routes/clipRoutes')
const thumbnailRoutes = require('./routes/thumbnailRoutes')
const creatorKitRoutes = require('./routes/creatorKitRoutes')
const usageRoutes = require('./routes/usageRoutes')
const adminRoutes = require('./routes/adminRoutes')
const { autoLoginAdmin, attachTokenUser } = require('./middleware/auth')
const { notFound, errorHandler } = require('./middleware/errorMiddleware')
const { isApifyConfigured } = require('./utils/apifyClient')
const { resolveProvider } = require('./utils/llmClient')
const { ensureYtDlpBinary, getMediaToolsStatus } = require('./adapters/mediaDownloader')

connectDB()

const app = express()

const corsOptions = {
  origin: (origin, callback) => callback(null, origin || true),
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin', 'Range', 'X-Admin-Secret'],
  exposedHeaders: ['Set-Cookie', 'Content-Disposition', 'Content-Range', 'Accept-Ranges', 'Content-Length'],
  optionsSuccessStatus: 200
}

app.use(cors(corsOptions))
app.options(/(.*)/, cors(corsOptions))
app.set('trust proxy', 1)
app.use(express.json({ limit: '50mb' }))
app.use(express.urlencoded({ extended: true, limit: '50mb' }))

app.use('/uploads', express.static(path.join(__dirname, 'uploads'), {
  setHeaders: (res, filePath) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
    res.setHeader('Accept-Ranges', 'bytes')
    if (res.req.query.download !== undefined) {
      const name = res.req.query.name || path.basename(filePath)
      res.setHeader('Content-Disposition', `attachment; filename="${String(name).replace(/"/g, '')}"`)
    }
  }
}))

const sessionSecret = process.env.SESSION_SECRET || 'change_me_social_ai'
app.use(session({
  secret: sessionSecret,
  proxy: true,
  resave: false,
  saveUninitialized: false,
  store: MongoStore.create({
    mongoUrl: process.env.MONGO_URI,
    collectionName: 'sessions'
  }),
  cookie: {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
    maxAge: 1000 * 60 * 60 * 24 * 7
  }
}))

app.use(autoLoginAdmin)
app.use(attachTokenUser)

app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'social-ai-backend' })
})

app.get('/api/health', (req, res) => {
  const llm = resolveProvider()
  const mediaTools = getMediaToolsStatus()
  const appEnvKeys = Object.keys(process.env)
    .filter(k => /^(ALLOW_APIFY|APIFY|GEMINI|GOOGLE|HF|MONGO|OPENAI|RSSHUB|TWITTER|YTDLP|AUTO_LOGIN)/i.test(k.trim()))
    .sort()
    .map(k => ({ key: k, hasValue: Boolean(String(process.env[k] || '').trim()) }))

  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptimeSec: Math.round(process.uptime()),
    render: process.env.RENDER_SERVICE_ID
      ? {
          serviceId: process.env.RENDER_SERVICE_ID,
          serviceName: process.env.RENDER_SERVICE_NAME || '',
          externalUrl: process.env.RENDER_EXTERNAL_URL || '',
          gitCommit: (process.env.RENDER_GIT_COMMIT || '').slice(0, 7)
        }
      : null,
    appEnvKeys,
    integrations: {
      apifyConfigured: isApifyConfigured(),
      apifyMediaFallbackEnabled: mediaTools.apifyMediaFallbackEnabled,
      llmConfigured: Boolean(llm.provider && llm.apiKey),
      llmProvider: llm.provider || null,
      googleConfigured: Boolean((process.env.GOOGLE_CLIENT_ID || '').trim()),
      hfConfigured: Boolean((process.env.HF_TOKEN || '').trim()),
      ytDlpReady: mediaTools.ytDlpReady,
      ytDlpVersion: mediaTools.ytDlpVersion,
      ffmpegReady: mediaTools.ffmpegReady
    }
  })
})

app.use('/api/users', userRoutes)
app.use('/api/niches', nicheRoutes)
app.use('/api/sources', sourceRoutes)
app.use('/api/stories', storyRoutes)
app.use('/api/scripts', scriptRoutes)
app.use('/api/viral-scripts', viralScriptRoutes)
app.use('/api/clips', clipRoutes)
app.use('/api/thumbnails', thumbnailRoutes)
app.use('/api/creator-kit', creatorKitRoutes)
app.use('/api/usage', usageRoutes)
app.use('/api/admin', adminRoutes)

app.use(notFound)
app.use(errorHandler)

const port = process.env.PORT || 5000
app.listen(port, () => {
  console.log(`Server running on port ${port}`)
  // Warm up / auto-bootstrap standalone yt-dlp binary in the background (essential on Render Node runtime)
  ensureYtDlpBinary()
    .then(bin => console.log(`[mediaDownloader] yt-dlp ready (${bin})`))
    .catch(err => console.warn(`[mediaDownloader] yt-dlp bootstrap deferred: ${err.message}`))
})
