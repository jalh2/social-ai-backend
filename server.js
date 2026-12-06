require('dotenv').config()
const express = require('express')
const cors = require('cors')
const path = require('path')
const session = require('express-session')
const MongoStore = require('connect-mongo')
const connectDB = require('./config')
const userRoutes = require('./routes/userRoutes')
const sourceRoutes = require('./routes/sourceRoutes')
const storyRoutes = require('./routes/storyRoutes')
const scriptRoutes = require('./routes/scriptRoutes')
const clipRoutes = require('./routes/clipRoutes')
const thumbnailRoutes = require('./routes/thumbnailRoutes')
const { autoLoginAdmin } = require('./middleware/auth')
const { notFound, errorHandler } = require('./middleware/errorMiddleware')

connectDB()

const app = express()

const corsOptions = {
  origin: (origin, callback) => callback(null, origin || true),
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin'],
  exposedHeaders: ['Set-Cookie', 'Content-Disposition'],
  optionsSuccessStatus: 200
}

app.use(cors(corsOptions))
app.options(/(.*)/, cors(corsOptions))
app.set('trust proxy', 1)
app.use(express.json({ limit: '50mb' }))
app.use(express.urlencoded({ extended: true, limit: '50mb' }))

app.use('/uploads', express.static(path.join(__dirname, 'uploads'), {
  setHeaders: (res, filePath) => {
    if (res.req.query.download !== undefined) {
      const name = res.req.query.name || path.basename(filePath)
      res.setHeader('Content-Disposition', `attachment; filename="${String(name).replace(/"/g, '')}"`)
    }
  }
}))

const sessionSecret = process.env.SESSION_SECRET || 'change_me_social_ai'
app.use(session({
  secret: sessionSecret,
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

app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'social-ai-backend' })
})

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() })
})

app.use('/api/users', userRoutes)
app.use('/api/sources', sourceRoutes)
app.use('/api/stories', storyRoutes)
app.use('/api/scripts', scriptRoutes)
app.use('/api/clips', clipRoutes)
app.use('/api/thumbnails', thumbnailRoutes)

app.use(notFound)
app.use(errorHandler)

const port = process.env.PORT || 5000
app.listen(port, () => {
  console.log(`Server running on port ${port}`)
})
