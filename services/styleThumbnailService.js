const path = require('path')
const fs = require('fs')
const sharp = require('sharp')
const Script = require('../models/scriptModel')
const ViralScript = require('../models/viralScriptModel')
const { generateStructuredJson } = require('../utils/llmClient')
const { recordLlmUsage, recordImageUsage } = require('./usageTrackerService')
const { THUMBNAILS_DIR, pruneOldThumbnails } = require('./thumbnailService')

const YOUTUBE_MAX_BYTES = Math.floor(1.95 * 1024 * 1024) // < 2MB YouTube guarantee

const STYLE_BRIEF_SCHEMA = {
  type: 'object',
  properties: {
    layout: { type: 'string', description: 'Spatial composition, rule-of-thirds placement, foreground/background hierarchy.' },
    subjectFraming: { type: 'string', description: 'Camera angle, crop level (close-up, chest-up), gaze direction, body pose energy.' },
    lighting: { type: 'string', description: 'Key light direction, rim/edge lighting color, contrast ratio, shadow depth.' },
    colorPaletteHex: {
      type: 'array',
      items: { type: 'string' },
      description: '3 to 5 dominant hex colors (e.g. #FF2A2A, #0D0F18) defining the visual mood.'
    },
    backgroundStyle: { type: 'string', description: 'Backdrop texture, blur/bokeh, gradients, glow effects, environmental cues (no specific copyrighted logos).' },
    typographyStyle: { type: 'string', description: 'Font weight, casing, outline/drop-shadow, color contrast, placement zone (without copying literal words).' },
    negativeSpaceZone: {
      type: 'string',
      enum: ['left', 'right', 'top', 'bottom', 'top-left', 'top-right', 'bottom-left', 'bottom-right'],
      description: 'Primary open zone where headline text sits cleanly without overlapping the subject face.'
    },
    moodKeywords: {
      type: 'array',
      items: { type: 'string' },
      description: '3 to 5 short aesthetic/emotional keywords.'
    }
  },
  required: [
    'layout',
    'subjectFraming',
    'lighting',
    'colorPaletteHex',
    'backgroundStyle',
    'typographyStyle',
    'negativeSpaceZone',
    'moodKeywords'
  ]
}

const HOOK_SUGGESTIONS_SCHEMA = {
  type: 'object',
  properties: {
    hooks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Full punchy 2-5 word thumbnail headline in ALL CAPS.' },
          line1: { type: 'string', description: 'Top line (1-3 words).' },
          line2: { type: 'string', description: 'Bottom accent line (1-3 words).' },
          angle: { type: 'string', description: 'Curiosity, contrast, warning, confession, or revelation.' },
          emotion: { type: 'string', description: 'Target facial expression for the creator (e.g. Shocked, Skeptical, Urgent).' }
        },
        required: ['text', 'line1', 'line2', 'angle', 'emotion']
      }
    }
  },
  required: ['hooks']
}

const escapeXml = (str = '') =>
  String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')

const slugify = (str = 'style-thumb') =>
  String(str || 'style-thumb')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'style-thumb'

const extractYoutubeVideoId = (rawUrl = '') => {
  const str = String(rawUrl || '').trim()
  if (!str) return null
  const patterns = [
    /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/|youtube\.com\/embed\/)([A-Za-z0-9_-]{11})/i,
    /^([A-Za-z0-9_-]{11})$/
  ]
  for (const re of patterns) {
    const m = str.match(re)
    if (m && m[1]) return m[1]
  }
  return null
}

const fetchYoutubeThumbnailBuffer = async (youtubeUrl) => {
  const videoId = extractYoutubeVideoId(youtubeUrl)
  if (!videoId) {
    const err = new Error('Invalid YouTube URL. Paste a valid youtube.com/watch, youtu.be, or youtube.com/shorts link.')
    err.statusCode = 400
    throw err
  }

  const candidates = [
    `https://img.youtube.com/vi/${videoId}/maxresdefault.jpg`,
    `https://img.youtube.com/vi/${videoId}/sddefault.jpg`,
    `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`
  ]

  for (const url of candidates) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(12000) })
      if (!res.ok) continue
      const arr = await res.arrayBuffer()
      const buf = Buffer.from(arr)
      if (buf.length > 2500) {
        return { buffer: buf, mimeType: 'image/jpeg', videoId, sourceUrl: url }
      }
    } catch {
      // try next resolution
    }
  }

  const err = new Error('Could not fetch thumbnail for that YouTube URL.')
  err.statusCode = 400
  throw err
}

const resizeForModel = async (imageBuffer, maxDim = 1024) => {
  const buf = await sharp(imageBuffer)
    .rotate()
    .resize(maxDim, maxDim, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 88 })
    .toBuffer()
  return { buffer: buf, mimeType: 'image/jpeg' }
}

const toGeminiSchema = (schema) => {
  if (!schema || typeof schema !== 'object') return schema
  const out = {}
  if (schema.type) out.type = String(schema.type).toUpperCase()
  if (schema.description) out.description = schema.description
  if (schema.enum) out.enum = schema.enum
  if (schema.properties) {
    out.properties = {}
    for (const [k, v] of Object.entries(schema.properties)) {
      out.properties[k] = toGeminiSchema(v)
    }
  }
  if (schema.required) out.required = schema.required
  if (schema.items) out.items = toGeminiSchema(schema.items)
  return out
}

/**
 * Step 1 of the Two-Step "Analyze Style, Then Generate" pipeline.
 * Extracts layout, lighting, color palette, typography, and negative space
 * while strictly ignoring the specific person, props, and literal words.
 */
const extractStyleBrief = async ({ imageBuffer, mimeType = 'image/jpeg', youtubeUrl = '' }) => {
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY is required in backend/.env for Style-Match AI.')
    err.statusCode = 400
    throw err
  }

  let refBuffer = imageBuffer
  let sourceUrl = ''

  if (!refBuffer && youtubeUrl) {
    const yt = await fetchYoutubeThumbnailBuffer(youtubeUrl)
    refBuffer = yt.buffer
    sourceUrl = yt.sourceUrl
  }

  if (!refBuffer) {
    const err = new Error('Provide a style reference image or a YouTube URL.')
    err.statusCode = 400
    throw err
  }

  const prepared = await resizeForModel(refBuffer, 1024)
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash'
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`

  const prompt = [
    'Analyze this viral video thumbnail purely as a visual art director.',
    'CRITICAL RULE: Completely IGNORE the specific person, identity, celebrity, brand logos, specific props, and literal words/text shown in the image.',
    'Extract ONLY the transferable visual design language: spatial layout, subject framing/crop, lighting setup (key light, rim light, contrast), exact 3-5 hex color palette, background treatment, typography style, and the open negative space zone where text belongs.',
    'Return strict JSON matching the schema.'
  ].join(' ')

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                mimeType: prepared.mimeType,
                data: prepared.buffer.toString('base64')
              }
            },
            { text: prompt }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.3,
        responseMimeType: 'application/json',
        responseSchema: toGeminiSchema(STYLE_BRIEF_SCHEMA)
      }
    }),
    signal: AbortSignal.timeout(45000)
  })

  const data = await res.json().catch(() => null)
  if (!res.ok) {
    const msg = data?.error?.message || `Gemini Vision error (${res.status})`
    throw new Error(msg)
  }

  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text
  if (!rawText) throw new Error('Gemini Vision returned an empty style brief.')

  const usage = data?.usageMetadata || {}
  recordLlmUsage({
    provider: 'gemini',
    model,
    feature: 'thumbnail_style_vision',
    category: 'vision',
    inputTokens: usage.promptTokenCount || 1200,
    outputTokens: usage.candidatesTokenCount || Math.ceil(rawText.length / 4),
    isEstimate: !(usage.promptTokenCount || usage.candidatesTokenCount)
  })

  const parsed = JSON.parse(rawText)
  const styleBrief = {
    layout: String(parsed.layout || ''),
    subjectFraming: String(parsed.subjectFraming || ''),
    lighting: String(parsed.lighting || ''),
    colorPaletteHex: Array.isArray(parsed.colorPaletteHex)
      ? parsed.colorPaletteHex.filter(c => /^#[0-9A-Fa-f]{6}$/.test(String(c || '').trim())).slice(0, 5)
      : ['#EF1D26', '#FFFFFF', '#0D0F18'],
    backgroundStyle: String(parsed.backgroundStyle || ''),
    typographyStyle: String(parsed.typographyStyle || ''),
    negativeSpaceZone: String(parsed.negativeSpaceZone || 'right'),
    moodKeywords: Array.isArray(parsed.moodKeywords) ? parsed.moodKeywords.slice(0, 5) : []
  }

  return {
    styleBrief,
    sourceUrl,
    referencePreviewDataUrl: `data:${prepared.mimeType};base64,${prepared.buffer.toString('base64')}`,
    preparedRefBuffer: prepared.buffer
  }
}

const pickAccentFromBrief = (styleBrief, fallback = '#FACC15') => {
  const palette = styleBrief?.colorPaletteHex || []
  for (const hex of palette) {
    if (!/^#[0-9A-Fa-f]{6}$/.test(hex)) continue
    const r = parseInt(hex.slice(1, 3), 16)
    const g = parseInt(hex.slice(3, 5), 16)
    const b = parseInt(hex.slice(5, 7), 16)
    const max = Math.max(r, g, b)
    const min = Math.min(r, g, b)
    // Prefer a vibrant saturated color over near-black or near-white
    if (max > 150 && (max - min) > 65) return hex
  }
  return fallback
}

const splitHeadline = (headline = '', line1 = '', line2 = '') => {
  const l1 = String(line1 || '').trim().toUpperCase()
  const l2 = String(line2 || '').trim().toUpperCase()
  if (l1 || l2) return [l1, l2]
  const words = String(headline || '').trim().toUpperCase().split(/\s+/).filter(Boolean)
  if (words.length <= 1) return [words[0] || '', '']
  if (words.length === 2) return [words[0], words[1]]
  const mid = Math.ceil(words.length / 2)
  return [words.slice(0, mid).join(' '), words.slice(mid).join(' ')]
}

const applyCleanPlateTypography = async ({ imageBuffer, width, height, headline, line1, line2, styleBrief, accentColor }) => {
  const [topLine, bottomLine] = splitHeadline(headline, line1, line2)
  if (!topLine && !bottomLine) return imageBuffer

  const safeAccent = /^#[0-9A-Fa-f]{6}$/.test(String(accentColor || ''))
    ? accentColor
    : pickAccentFromBrief(styleBrief, '#FACC15')

  const zone = String(styleBrief?.negativeSpaceZone || 'right').toLowerCase()
  const isVertical = height > width
  const longest = Math.max(topLine.length, bottomLine.length, 4)

  const baseSize = isVertical
    ? (longest <= 7 ? 124 : longest <= 11 ? 98 : 78)
    : (longest <= 7 ? 122 : longest <= 11 ? 98 : 76)

  let cx = Math.round(width * 0.72)
  let cy = Math.round(height * 0.48)

  if (zone.includes('left')) cx = Math.round(width * 0.28)
  else if (zone.includes('right')) cx = Math.round(width * 0.72)
  else cx = Math.round(width * 0.5)

  if (zone.includes('top')) cy = Math.round(height * (isVertical ? 0.2 : 0.28))
  else if (zone.includes('bottom')) cy = Math.round(height * (isVertical ? 0.78 : 0.72))
  else cy = Math.round(height * 0.48)

  const hasTwo = Boolean(topLine && bottomLine)
  const y1 = hasTwo ? cy - Math.round(baseSize * 0.12) : cy + Math.round(baseSize * 0.3)
  const y2 = y1 + Math.round(baseSize * 1.06)

  const svg = `
    <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <filter id="styleDrop" x="-20%" y="-20%" width="140%" height="140%">
          <feDropShadow dx="0" dy="8" stdDeviation="6" flood-color="#000000" flood-opacity="0.95" />
        </filter>
      </defs>
      ${topLine ? `
      <text
        x="${cx}"
        y="${y1}"
        text-anchor="middle"
        font-family="Impact, 'Arial Black', 'Segoe UI Black', sans-serif"
        font-style="italic"
        font-weight="900"
        font-size="${baseSize}"
        fill="#FFFFFF"
        stroke="#000000"
        stroke-width="16"
        stroke-linejoin="round"
        paint-order="stroke"
        filter="url(#styleDrop)"
      >${escapeXml(topLine)}</text>` : ''}
      ${bottomLine ? `
      <text
        x="${cx}"
        y="${y2}"
        text-anchor="middle"
        font-family="Impact, 'Arial Black', 'Segoe UI Black', sans-serif"
        font-style="italic"
        font-weight="900"
        font-size="${baseSize}"
        fill="${safeAccent}"
        stroke="#000000"
        stroke-width="16"
        stroke-linejoin="round"
        paint-order="stroke"
        filter="url(#styleDrop)"
      >${escapeXml(bottomLine)}</text>` : ''}
    </svg>
  `

  return sharp(imageBuffer)
    .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
    .toBuffer()
}

const encodeUnder2MbJpeg = async (imageBuffer, width, height) => {
  const qualities = [90, 84, 78, 70]
  let outBuffer = null

  for (const quality of qualities) {
    outBuffer = await sharp(imageBuffer)
      .resize(width, height, { fit: 'cover', position: 'centre' })
      .jpeg({ quality, mozjpeg: true })
      .toBuffer()

    if (outBuffer.length <= YOUTUBE_MAX_BYTES) break
  }

  return outBuffer
}

const callGeminiStyleGenerate = async ({ parts, aspectRatio = '16:9' }) => {
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY is required in backend/.env for Style-Match AI.')
    err.statusCode = 400
    throw err
  }

  const model = process.env.GEMINI_IMAGE_MODEL || 'gemini-3.1-flash-image'
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseModalities: ['IMAGE'],
        imageConfig: {
          aspectRatio: aspectRatio === '9:16' ? '9:16' : '16:9'
        }
      }
    }),
    signal: AbortSignal.timeout(70000)
  })

  const data = await res.json().catch(() => null)
  if (!res.ok) {
    const msg = data?.error?.message || `Gemini image API error (${res.status})`
    throw new Error(msg)
  }

  const outParts = data?.candidates?.[0]?.content?.parts || []
  const imgPart = outParts.find(p => p.inlineData && p.inlineData.data)
  if (!imgPart) {
    throw new Error('Gemini image model did not return an image.')
  }

  const usage = data?.usageMetadata || {}
  recordImageUsage({
    provider: 'gemini',
    model,
    feature: 'thumbnail_image_gen',
    imageCount: 1,
    inputTokens: usage.promptTokenCount || 0,
    outputTokens: usage.candidatesTokenCount || 0,
    meta: { aspectRatio }
  })

  return Buffer.from(imgPart.inlineData.data, 'base64')
}

/**
 * Step 2 & 3: Multi-reference style-matched generation + Sharp < 2MB export.
 */
const generateStyleThumbnail = async ({
  styleRefBuffer = null,
  styleRefMime = 'image/jpeg',
  youtubeUrl = '',
  styleBrief = null,
  creatorAssets = [],
  headline = '',
  line1 = '',
  line2 = '',
  aspectRatio = '16:9',
  textMode = 'baked',
  variationCount = 1,
  accentColor = '',
  extraNotes = ''
}) => {
  if (!Array.isArray(creatorAssets) || creatorAssets.length === 0) {
    const err = new Error('Upload at least 1 creator asset (or pick a headshot from your Creator Kit).')
    err.statusCode = 400
    throw err
  }

  let refBuf = styleRefBuffer
  let resolvedBrief = styleBrief

  if (!refBuf && youtubeUrl) {
    const yt = await fetchYoutubeThumbnailBuffer(youtubeUrl)
    refBuf = yt.buffer
  }

  if (!resolvedBrief) {
    if (!refBuf) {
      const err = new Error('Provide a style reference image, YouTube URL, or saved Style Brief.')
      err.statusCode = 400
      throw err
    }
    const extracted = await extractStyleBrief({ imageBuffer: refBuf, mimeType: styleRefMime })
    resolvedBrief = extracted.styleBrief
    refBuf = extracted.preparedRefBuffer
  } else if (refBuf) {
    const prepared = await resizeForModel(refBuf, 1024)
    refBuf = prepared.buffer
  }

  const preparedAssets = await Promise.all(
    creatorAssets.slice(0, 3).map(asset => resizeForModel(asset.buffer, 1024))
  )

  const normalizedRatio = aspectRatio === '9:16' ? '9:16' : '16:9'
  const targetWidth = normalizedRatio === '9:16' ? 1080 : 1280
  const targetHeight = normalizedRatio === '9:16' ? 1920 : 720
  const count = Math.min(2, Math.max(1, Number(variationCount) || 1))
  const combinedHeadline = String(headline || `${line1 || ''} ${line2 || ''}`).trim()

  fs.mkdirSync(THUMBNAILS_DIR, { recursive: true })

  const variationPromises = Array.from({ length: count }).map(async (_, idx) => {
    const parts = []

    parts.push({
      text: [
        `You are an elite viral YouTube/Reels thumbnail designer. Create a high-CTR ${normalizedRatio} thumbnail (Variation ${idx + 1} of ${count}).`,
        'Follow the STYLE BRIEF JSON below for lighting, color palette, framing, contrast, and composition.',
        `STYLE BRIEF JSON:\n${JSON.stringify(resolvedBrief, null, 2)}`,
        idx === 1 ? 'For Variation 2, subtly shift camera energy/lighting rim or background drama while staying faithful to the style brief.' : ''
      ].filter(Boolean).join('\n\n')
    })

    if (refBuf) {
      parts.push({
        text: 'STYLE REFERENCE IMAGE (match ONLY its visual mood, lighting, contrast, color grading, and layout — NEVER copy the person, face, clothing, logos, or words from this image):'
      })
      parts.push({
        inlineData: {
          mimeType: 'image/jpeg',
          data: refBuf.toString('base64')
        }
      })
    }

    parts.push({
      text: `CREATOR ASSETS (${preparedAssets.length} image(s) — feature THIS exact person/subject as the unmistakable hero of the thumbnail, preserving their likeness and expression while relighting them to match the Style Brief):`
    })

    for (const asset of preparedAssets) {
      parts.push({
        inlineData: {
          mimeType: asset.mimeType,
          data: asset.buffer.toString('base64')
        }
      })
    }

    const textInstruction = textMode === 'clean_plate'
      ? `CLEAN PLATE MODE: Do NOT render ANY text, letters, numbers, or logos anywhere on the image. Leave clean, uncluttered negative space in the "${resolvedBrief.negativeSpaceZone || 'right'}" zone so typography can be layered cleanly afterwards.`
      : combinedHeadline
        ? `BAKED-IN HEADLINE MODE: Render the exact short bold headline "${combinedHeadline.toUpperCase()}" in the "${resolvedBrief.negativeSpaceZone || 'right'}" zone, styled to match "${resolvedBrief.typographyStyle}" with ultra-high legibility at small mobile sizes. Spell every letter accurately.`
        : 'Do NOT add any random text or watermarks.'

    parts.push({
      text: [
        `TARGET ASPECT RATIO: ${normalizedRatio}.`,
        textInstruction,
        extraNotes ? `ADDITIONAL CREATOR DIRECTION: ${String(extraNotes).trim()}` : '',
        'Output a crisp, high-contrast, scroll-stopping thumbnail image.'
      ].filter(Boolean).join('\n')
    })

    let rawImage = await callGeminiStyleGenerate({ parts, aspectRatio: normalizedRatio })

    // Resize to exact dimensions first before optional clean-plate text overlay
    rawImage = await sharp(rawImage)
      .resize(targetWidth, targetHeight, { fit: 'cover', position: 'centre' })
      .png()
      .toBuffer()

    if (textMode === 'clean_plate' && (combinedHeadline || line1 || line2)) {
      rawImage = await applyCleanPlateTypography({
        imageBuffer: rawImage,
        width: targetWidth,
        height: targetHeight,
        headline: combinedHeadline,
        line1,
        line2,
        styleBrief: resolvedBrief,
        accentColor
      })
    }

    const finalJpeg = await encodeUnder2MbJpeg(rawImage, targetWidth, targetHeight)
    const label = combinedHeadline || 'style-match'
    const fileName = `${Date.now()}-${idx + 1}-${slugify(label)}.jpg`
    fs.writeFileSync(path.join(THUMBNAILS_DIR, fileName), finalJpeg)

    return {
      fileName,
      localUrl: `/uploads/thumbnails/${encodeURIComponent(fileName)}`,
      mimeType: 'image/jpeg',
      width: targetWidth,
      height: targetHeight,
      sizeBytes: finalJpeg.length,
      aspectRatio: normalizedRatio,
      textMode,
      dataUrl: `data:image/jpeg;base64,${finalJpeg.toString('base64')}`
    }
  })

  const variations = await Promise.all(variationPromises)
  pruneOldThumbnails()

  return {
    styleBrief: resolvedBrief,
    variations
  }
}

/**
 * Generates 6 punchy 2-5 word thumbnail hooks from a Mode A Script, Mode B ViralScript, or raw topic.
 */
const suggestThumbnailHooks = async ({ scriptId = null, viralScriptId = null, topic = '', userId = null }) => {
  let contextTitle = ''
  let contextBody = ''

  if (scriptId) {
    const query = userId ? { _id: scriptId, userId } : { _id: scriptId }
    const script = await Script.findOne(query).lean()
    if (!script) {
      const err = new Error('Script not found.')
      err.statusCode = 404
      throw err
    }
    contextTitle = script.title || ''
    const beatsText = (script.beats || [])
      .slice(0, 5)
      .map(b => `${b.heading}: ${b.creatorCommentary || b.informationBlock || ''}`)
      .join('\n')
    contextBody = `Subtitle: ${script.subtitle || ''}\nAngle: ${script.creatorAngle || ''}\nBeats:\n${beatsText}`
  } else if (viralScriptId) {
    const query = userId ? { _id: viralScriptId, userId } : { _id: viralScriptId }
    const vs = await ViralScript.findOne(query).lean()
    if (!vs) {
      const err = new Error('Viral script not found.')
      err.statusCode = 404
      throw err
    }
    contextTitle = vs.sourceItem?.title || vs.variations?.[0]?.angleTitle || ''
    const varSummary = (vs.variations || [])
      .map((v, i) => `Variation ${i + 1}: ${v.angleTitle} — ${v.scenes?.[0]?.spokenLines || ''}`)
      .join('\n')
    contextBody = [
      `Core Pain: ${vs.targetAudienceSnapshot?.corePainOrContradiction || ''}`,
      `Concept: ${vs.deconstruction?.concept || ''}`,
      varSummary
    ].join('\n')
  } else if (String(topic || '').trim()) {
    contextTitle = String(topic).trim()
    contextBody = contextTitle
  } else {
    const err = new Error('Provide a scriptId, viralScriptId, or topic to suggest thumbnail hooks.')
    err.statusCode = 400
    throw err
  }

  const systemPrompt = [
    'You are a world-class YouTube & short-form thumbnail strategist.',
    'Generate 6 ultra-punchy thumbnail text hooks that complement the video title without repeating it verbatim.',
    'STRICT RULES:',
    '- Every hook MUST be 2 to 5 words total (readable in 0.5 seconds at 168px mobile width).',
    '- Split each hook cleanly into line1 (1-3 words) and line2 (1-3 words, the emotional punch word).',
    '- Vary the angles across curiosity gap, warning, contrast, confession, and bold claim.'
  ].join('\n')

  const userPrompt = `VIDEO TITLE / TOPIC:\n${contextTitle}\n\nSCRIPT CONTEXT:\n${contextBody.slice(0, 2400)}`

  const { data, provider, model } = await generateStructuredJson({
    systemPrompt,
    userPrompt,
    jsonSchema: HOOK_SUGGESTIONS_SCHEMA,
    schemaName: 'thumbnail_hook_suggestions'
  })

  const hooks = Array.isArray(data?.hooks) ? data.hooks.slice(0, 6) : []
  return {
    sourceTitle: contextTitle,
    hooks,
    provider,
    model
  }
}

module.exports = {
  extractStyleBrief,
  generateStyleThumbnail,
  suggestThumbnailHooks,
  fetchYoutubeThumbnailBuffer,
  extractYoutubeVideoId
}
