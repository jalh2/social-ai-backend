const path = require('path')
const fs = require('fs')
const sharp = require('sharp')
const { recordImageUsage } = require('./usageTrackerService')

const THUMBNAILS_DIR = path.join(__dirname, '..', 'uploads', 'thumbnails')
const MAX_SAVED_THUMBNAILS = 20

const DEFAULT_SUBJECT_EFFECT_PROMPT =
  "Increase image sharpness to the max, add color contrast shade/texture/highlight that mimics popular YouTube thumbnails, make image 4k quality so the cutout don't reduce in quality. Don't edit or change the picture or position of the character just add the edits but keep the image as is. Apply dramatic color grading with higher contrast, deepening shadows and pushing a cinematic tone typical of popular YouTube thumbnails. Everything around him should be dim, the subject should be the only thing with color. Add realistic tears, add realistic red puffy eyes. Do NOT add any text, letters, logos, or watermarks."

const escapeXml = (str = '') =>
  String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')

const splitTwoLines = (caption = '') => {
  const words = String(caption || '').trim().toUpperCase().split(/\s+/).filter(Boolean)
  if (words.length <= 1) return [words[0] || '', '']
  if (words.length === 2) return [words[0], words[1]]
  const mid = Math.ceil(words.length / 2)
  return [words.slice(0, mid).join(' '), words.slice(mid).join(' ')]
}

const slugify = (str = 'thumbnail') =>
  String(str || 'thumbnail')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'thumbnail'

const callHuggingFaceImageEdit = async ({
  imageBuffer,
  mimeType = 'image/jpeg',
  prompt,
  feature = 'thumbnail_ai_face_effect',
  meta = {}
}) => {
  const token = process.env.HF_TOKEN
  if (!token) {
    throw new Error('HF_TOKEN is not set in backend/.env.')
  }

  const { InferenceClient } = await import('@huggingface/inference')
  const client = new InferenceClient(token)
  const model = process.env.HF_IMAGE_MODEL || 'black-forest-labs/FLUX.1-Kontext-dev'
  const provider = process.env.HF_IMAGE_PROVIDER || 'auto'

  const inputBlob = new Blob([imageBuffer], { type: mimeType || 'image/jpeg' })
  const outBlob = await client.imageToImage({
    provider,
    model,
    inputs: inputBlob,
    parameters: {
      prompt
    }
  })

  if (!outBlob || typeof outBlob.arrayBuffer !== 'function') {
    throw new Error('Hugging Face returned an unexpected response.')
  }

  const arrayBuffer = await outBlob.arrayBuffer()
  const buffer = Buffer.from(arrayBuffer)

  recordImageUsage({
    provider: 'huggingface',
    model,
    feature,
    imageCount: 1,
    meta
  })

  return { buffer, provider: 'huggingface', model }
}

const callGeminiImageEdit = async ({
  imageBuffer,
  mimeType = 'image/jpeg',
  prompt,
  feature = 'thumbnail_ai_face_effect',
  meta = {}
}) => {
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not set in backend/.env.')
  }

  const model = process.env.GEMINI_IMAGE_MODEL || 'gemini-3.1-flash-image'
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            {
              inlineData: {
                mimeType: mimeType || 'image/jpeg',
                data: imageBuffer.toString('base64')
              }
            },
            { text: prompt }
          ]
        }
      ],
      generationConfig: {
        responseModalities: ['IMAGE']
      }
    }),
    signal: AbortSignal.timeout(70000)
  })

  const data = await res.json().catch(() => null)
  if (!res.ok) {
    const msg = data?.error?.message || `Gemini image API error (${res.status})`
    throw new Error(msg)
  }

  const parts = data?.candidates?.[0]?.content?.parts || []
  const imgPart = parts.find(p => p.inlineData && p.inlineData.data)
  if (!imgPart) {
    throw new Error('Gemini image model returned no image.')
  }

  const usage = data?.usageMetadata || {}
  recordImageUsage({
    provider: 'gemini',
    model,
    feature,
    imageCount: 1,
    inputTokens: usage.promptTokenCount || 0,
    outputTokens: usage.candidatesTokenCount || 0,
    meta
  })

  return {
    buffer: Buffer.from(imgPart.inlineData.data, 'base64'),
    provider: 'gemini',
    model
  }
}

const callPortraitImageEdit = async ({
  imageBuffer,
  mimeType = 'image/jpeg',
  prompt,
  feature = 'thumbnail_ai_face_effect',
  meta = {}
}) => {
  if (process.env.GEMINI_API_KEY) {
    try {
      return await callGeminiImageEdit({ imageBuffer, mimeType, prompt, feature, meta })
    } catch (geminiErr) {
      if (process.env.HF_TOKEN) {
        return callHuggingFaceImageEdit({ imageBuffer, mimeType, prompt, feature, meta })
      }
      throw geminiErr
    }
  }
  if (process.env.HF_TOKEN) {
    return callHuggingFaceImageEdit({ imageBuffer, mimeType, prompt, feature, meta })
  }
  throw new Error('GEMINI_API_KEY or HF_TOKEN is required in backend/.env for AI image editing.')
}

/**
 * Prepares an uploaded image for AI editing. If the image is a transparent cutout,
 * extracts its alpha channel so it can be restored after the AI edit and flattens
 * onto a clean neutral dark background for the model.
 */
const prepareInputForAiEdit = async (imageBuffer) => {
  const oriented = sharp(imageBuffer).rotate()
  const meta = await oriented.metadata()
  const origWidth = meta.width || 1024
  const origHeight = meta.height || 1024

  let alphaChannelBuffer = null
  if (meta.hasAlpha) {
    const { data } = await sharp(imageBuffer)
      .rotate()
      .ensureAlpha()
      .extractChannel('alpha')
      .raw()
      .toBuffer({ resolveWithObject: true })

    let transparentPixels = 0
    const step = Math.max(1, Math.floor(data.length / 4000))
    for (let i = 0; i < data.length; i += step) {
      if (data[i] < 245) {
        transparentPixels += 1
        if (transparentPixels > 8) break
      }
    }

    if (transparentPixels > 8) {
      alphaChannelBuffer = await sharp(imageBuffer)
        .rotate()
        .ensureAlpha()
        .extractChannel('alpha')
        .png()
        .toBuffer()
    }
  }

  let modelPipeline = sharp(imageBuffer).rotate()
  if (alphaChannelBuffer) {
    modelPipeline = modelPipeline.flatten({ background: { r: 18, g: 20, b: 26 } })
  }

  const modelInputBuffer = await modelPipeline
    .resize(1536, 1536, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 92 })
    .toBuffer()

  return {
    modelInputBuffer,
    modelMimeType: 'image/jpeg',
    origWidth,
    origHeight,
    alphaChannelBuffer
  }
}

const restoreAlphaIfNeeded = async (editedBuffer, alphaChannelBuffer) => {
  if (!alphaChannelBuffer) return editedBuffer
  const outMeta = await sharp(editedBuffer).metadata()
  const w = outMeta.width || 1024
  const h = outMeta.height || 1024

  const resizedAlpha = await sharp(alphaChannelBuffer)
    .resize(w, h, { fit: 'fill', kernel: sharp.kernel.lanczos3 })
    .toBuffer()

  return sharp(editedBuffer)
    .removeAlpha()
    .joinChannel(resizedAlpha)
    .png({ compressionLevel: 8 })
    .toBuffer()
}

/**
 * Adds photorealistic AI teardrops & red puffy eyes to a portrait while preserving
 * identity, framing, lighting, and any existing transparent cutout alpha mask.
 */
const applyAiTeardrop = async ({ imageBuffer, mimeType = 'image/jpeg', intensity = 0.8 }) => {
  const clampedIntensity = Math.max(0.3, Math.min(1.0, Number(intensity) || 0.8))
  const prepared = await prepareInputForAiEdit(imageBuffer)

  let intensityDesc = 'moderate, clearly visible emotional crying with noticeable red puffy eyelids, slightly bloodshot watery eyes, and realistic glistening clear tear streams and droplets rolling down both cheeks'
  if (clampedIntensity < 0.55) {
    intensityDesc = 'subtle, restrained emotional crying with lightly reddened eyes, glossy watery lower eyelids, and a single delicate realistic clear teardrop glistening on each cheek'
  } else if (clampedIntensity >= 0.85) {
    intensityDesc = 'intense, dramatic YouTube-thumbnail emotional crying with deeply red bloodshot puffy eyes, swollen glossy lower eyelids, and prominent photorealistic 3D glistening tear streams and hanging tear droplets running down both cheeks'
  }

  const prompt = [
    `Edit this portrait photo to add ${intensityDesc}.`,
    'Make the tears look 100% photorealistic with natural liquid refraction, subtle specular light catchlights matching the existing lighting direction, and realistic wet skin sheen.',
    'STRICT RULES: Keep the exact same person, facial identity, expression, hair, clothing, pose, camera angle, framing, color tone, and background completely unchanged — ONLY add the realistic tears and red puffy watery eyes.',
    'Do NOT crop, zoom, reposition, or distort the face. Do NOT add any text, letters, logos, or watermarks.'
  ].join(' ')

  const aiResult = await callPortraitImageEdit({
    imageBuffer: prepared.modelInputBuffer,
    mimeType: prepared.modelMimeType,
    prompt,
    feature: 'thumbnail_ai_teardrop',
    meta: { intensity: clampedIntensity }
  })

  let finalBuffer = await restoreAlphaIfNeeded(aiResult.buffer, prepared.alphaChannelBuffer)
  let outMime = 'image/png'

  if (!prepared.alphaChannelBuffer) {
    finalBuffer = await sharp(finalBuffer)
      .png({ compressionLevel: 7 })
      .toBuffer()
  }

  const outMeta = await sharp(finalBuffer).metadata()
  return {
    buffer: finalBuffer,
    mimeType: outMime,
    width: outMeta.width || prepared.origWidth,
    height: outMeta.height || prepared.origHeight,
    dataUrl: `data:${outMime};base64,${finalBuffer.toString('base64')}`,
    provider: aiResult.provider,
    model: aiResult.model
  }
}

/**
 * Turns a blurry or low-resolution photo into a crisp, ultra-sharp 4K studio-quality image
 * using AI restoration + Lanczos3 4K scaling (3840px long edge).
 */
const enhancePhotoTo4k = async ({ imageBuffer, mimeType = 'image/jpeg' }) => {
  const prepared = await prepareInputForAiEdit(imageBuffer)

  const prompt = [
    'Restore, deblur, and upscale this photo to ultra-sharp 4K professional DSLR studio photograph quality.',
    'Completely eliminate motion blur, out-of-focus softness, pixelation, JPEG compression artifacts, and digital noise.',
    'Recover crisp, natural high-resolution detail across the entire image: razor-sharp eyes and natural catchlights, realistic eyelashes, individual hair strands, authentic natural skin texture, and crisp clothing/fabric edges.',
    'Apply subtle, balanced studio clarity and micro-contrast so the image pops cleanly on YouTube thumbnails without looking over-processed or plastic.',
    'STRICT RULES: Preserve the EXACT same person, facial features, identity, expression, age, hair, clothing, pose, framing, lighting, and background. Do NOT invent new objects, change the face, or alter the composition. Do NOT add any text, letters, logos, or watermarks.'
  ].join(' ')

  const aiResult = await callPortraitImageEdit({
    imageBuffer: prepared.modelInputBuffer,
    mimeType: prepared.modelMimeType,
    prompt,
    feature: 'thumbnail_ai_enhance_4k',
    meta: { targetResolution: '4K' }
  })

  // Compute exact 4K target dimensions (3840px on the longest side) preserving original aspect ratio
  const aspect = prepared.origWidth / Math.max(1, prepared.origHeight)
  const targetWidth = aspect >= 1 ? 3840 : Math.max(64, Math.round(3840 * aspect))
  const targetHeight = aspect >= 1 ? Math.max(64, Math.round(3840 / aspect)) : 3840

  const upscaledAi = await sharp(aiResult.buffer)
    .resize(targetWidth, targetHeight, {
      fit: 'fill',
      kernel: sharp.kernel.lanczos3
    })
    .sharpen({ sigma: 0.9, m1: 0.8, m2: 1.6 })
    .toBuffer()

  let finalBuffer
  let outMime

  if (prepared.alphaChannelBuffer) {
    finalBuffer = await restoreAlphaIfNeeded(upscaledAi, prepared.alphaChannelBuffer)
    outMime = 'image/png'
  } else {
    finalBuffer = await sharp(upscaledAi)
      .jpeg({ quality: 94, mozjpeg: true })
      .toBuffer()
    outMime = 'image/jpeg'
  }

  const outMeta = await sharp(finalBuffer).metadata()
  return {
    buffer: finalBuffer,
    mimeType: outMime,
    width: outMeta.width || targetWidth,
    height: outMeta.height || targetHeight,
    dataUrl: `data:${outMime};base64,${finalBuffer.toString('base64')}`,
    provider: aiResult.provider,
    model: aiResult.model
  }
}

/**
 * Converts a solid #00FF00 green-screen backdrop into clean alpha transparency using sharp.
 */
const chromaKeyGreenToTransparent = async (imageBuffer) => {
  const { data, info } = await sharp(imageBuffer)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })

  for (let i = 0; i < data.length; i += 4) {
    const r = data[i]
    const g = data[i + 1]
    const b = data[i + 2]
    const greenDominance = g - Math.max(r, b)
    if (g > 110 && greenDominance > 45) {
      data[i + 3] = 0
    } else if (g > 90 && greenDominance > 22) {
      // Soft edge feathering + green spill suppression
      const alphaFactor = Math.max(0, 1 - (greenDominance - 22) / 23)
      data[i + 3] = Math.round(data[i + 3] * alphaFactor)
      data[i + 1] = Math.min(g, Math.max(r, b) + 12)
    }
  }

  return sharp(data, {
    raw: { width: info.width, height: info.height, channels: 4 }
  })
    .png()
    .toBuffer()
}

const removeBackground = async ({ imageBuffer, mimeType = 'image/jpeg' }) => {
  // Path 1: remove.bg API if REMOVE_BG_API_KEY is configured
  if (process.env.REMOVE_BG_API_KEY) {
    const form = new FormData()
    form.append('image_file', new Blob([imageBuffer], { type: mimeType }), 'subject.png')
    form.append('size', 'auto')

    const res = await fetch('https://api.remove.bg/v1.0/removebg', {
      method: 'POST',
      headers: { 'X-Api-Key': process.env.REMOVE_BG_API_KEY },
      body: form,
      signal: AbortSignal.timeout(30000)
    })
    if (!res.ok) {
      throw new Error(`remove.bg error (${res.status})`)
    }
    const arrayBuf = await res.arrayBuffer()
    return Buffer.from(arrayBuf)
  }

  // Path 2: Gemini solid green-screen isolation + sharp chroma-key alpha cutout
  const greenPrompt = [
    'Isolate the main person in this photo completely and replace the entire background with a flat, solid, uniform bright chroma-key green (#00FF00) background with zero gradients or shadows.',
    'Do NOT edit, move, crop, or change the person, their face, hair, clothing, or position at all — ONLY replace the background with solid #00FF00 green.',
    'Keep crisp, clean edges around the hair and shoulders. Do NOT add any text or watermarks.'
  ].join(' ')

  const greenResult = await callPortraitImageEdit({
    imageBuffer,
    mimeType,
    prompt: greenPrompt,
    feature: 'thumbnail_ai_face_effect',
    meta: { action: 'remove_bg' }
  })
  return chromaKeyGreenToTransparent(greenResult.buffer)
}

const prepareSubject = async ({
  imageBuffer,
  mimeType = 'image/jpeg',
  removeBg = false,
  applyAiEffect = false,
  customPrompt = ''
}) => {
  let working = imageBuffer
  let workingMime = mimeType
  const warnings = []

  if (applyAiEffect) {
    const basePrompt = String(customPrompt || '').trim() || DEFAULT_SUBJECT_EFFECT_PROMPT
    const fullPrompt = removeBg
      ? `${basePrompt} Also completely remove the original background and place the subject cleanly on a flat solid chroma-key green (#00FF00) background with zero gradients so the cutout stays razor sharp.`
      : basePrompt

    try {
      const styledResult = await callPortraitImageEdit({
        imageBuffer: working,
        mimeType: workingMime,
        prompt: fullPrompt,
        feature: 'thumbnail_ai_face_effect',
        meta: { removeBg }
      })
      working = removeBg ? await chromaKeyGreenToTransparent(styledResult.buffer) : styledResult.buffer
      workingMime = 'image/png'
    } catch (err) {
      warnings.push(`AI effect unavailable (${err.message}); applied local Sharp high-contrast dramatic grade.`)
      // Fallback: strong local sharp dramatic enhancement
      working = await sharp(working)
        .rotate()
        .modulate({ saturation: 1.25, brightness: 0.95 })
        .linear(1.22, -16)
        .sharpen({ sigma: 2.0, m1: 1.4, m2: 2.8 })
        .png()
        .toBuffer()
      workingMime = 'image/png'
    }
  } else if (removeBg) {
    try {
      working = await removeBackground({ imageBuffer: working, mimeType: workingMime })
      workingMime = 'image/png'
    } catch (err) {
      warnings.push(`Background removal unavailable (${err.message}).`)
    }
  }

  return {
    buffer: working,
    mimeType: workingMime,
    dataUrl: `data:${workingMime};base64,${working.toString('base64')}`,
    warning: warnings.join(' ')
  }
}

const pruneOldThumbnails = () => {
  if (!fs.existsSync(THUMBNAILS_DIR)) return
  const files = fs
    .readdirSync(THUMBNAILS_DIR)
    .filter(f => /\.(png|jpe?g|webp)$/i.test(f))
    .map(fileName => {
      const full = path.join(THUMBNAILS_DIR, fileName)
      return { fileName, full, mtime: fs.statSync(full).mtimeMs }
    })
    .sort((a, b) => b.mtime - a.mtime)

  for (const old of files.slice(MAX_SAVED_THUMBNAILS)) {
    try {
      fs.unlinkSync(old.full)
    } catch {
      // ignore
    }
  }
}

const buildCommentaryThumbnail = async ({
  imageBuffer,
  caption = '',
  line1 = '',
  line2 = '',
  zoom = 1.15,
  offsetX = 0,
  offsetY = 0,
  textOffsetX = 0,
  textOffsetY = 0,
  textScale = 1,
  line2Color = '#EF1D26',
  dramaticGrade = true,
  width = 1280,
  height = 720
}) => {
  const [auto1, auto2] = splitTwoLines(caption)
  const topLine = (line1 || auto1).trim().toUpperCase()
  const bottomLine = (line2 || auto2).trim().toUpperCase()

  const safeAccent = /^#[0-9A-Fa-f]{6}$/.test(String(line2Color || '')) ? line2Color : '#EF1D26'
  const clampedZoom = Math.min(2.5, Math.max(0.5, Number(zoom) || 1.15))
  const shiftX = Math.max(-640, Math.min(640, Math.round(Number(offsetX) || 0)))
  const shiftY = Math.max(-360, Math.min(360, Math.round(Number(offsetY) || 0)))
  const tShiftX = Math.max(-620, Math.min(620, Math.round(Number(textOffsetX) || 0)))
  const tShiftY = Math.max(-340, Math.min(340, Math.round(Number(textOffsetY) || 0)))
  const tScale = Math.min(1.8, Math.max(0.5, Number(textScale) || 1))

  const longest = Math.max(topLine.length, bottomLine.length, 4)
  const baseFontSize = longest <= 6 ? 132 : longest <= 9 ? 112 : longest <= 13 ? 90 : 72
  const fontSize = Math.round(baseFontSize * tScale)

  // 1. Scale subject relative to canvas height * zoom, preserving aspect ratio & transparency
  const meta = await sharp(imageBuffer).rotate().metadata()
  const srcW = meta.width || 800
  const srcH = meta.height || 800
  const baseScale = height / srcH
  const targetW = Math.max(64, Math.round(srcW * baseScale * clampedZoom))
  const targetH = Math.max(64, Math.round(srcH * baseScale * clampedZoom))

  let subjectPipeline = sharp(imageBuffer)
    .rotate()
    .resize(targetW, targetH, { fit: 'inside' })
    .ensureAlpha()

  if (dramaticGrade) {
    subjectPipeline = subjectPipeline
      .modulate({ saturation: 1.18, brightness: 0.96 })
      .linear(1.16, -12)
      .sharpen({ sigma: 1.8, m1: 1.2, m2: 2.4 })
  }

  const resizedSubject = await subjectPipeline.png().toBuffer()
  const resizedMeta = await sharp(resizedSubject).metadata()
  const rW = resizedMeta.width || targetW
  const rH = resizedMeta.height || targetH

  // Default anchor: centered around left 34% of 1280x720 + user drag offsetX/offsetY
  const defaultCenterX = Math.round(width * 0.33)
  const defaultCenterY = Math.round(height * 0.5)
  const rawLeft = Math.round(defaultCenterX - rW / 2 + shiftX)
  const rawTop = Math.round(defaultCenterY - rH / 2 + shiftY)

  // Crop subject safely to the 1280x720 viewport so sharp composite never overflows
  const extractLeft = Math.max(0, -rawLeft)
  const extractTop = Math.max(0, -rawTop)
  const pasteLeft = Math.max(0, rawLeft)
  const pasteTop = Math.max(0, rawTop)
  const extractWidth = Math.min(rW - extractLeft, width - pasteLeft)
  const extractHeight = Math.min(rH - extractTop, height - pasteTop)

  const compositeLayers = []

  // Subtle dim studio backdrop glow behind the subject
  const backdropSvg = `
    <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <radialGradient id="studioGlow" cx="32%" cy="46%" r="58%">
          <stop offset="0%" stop-color="#222530" stop-opacity="1" />
          <stop offset="65%" stop-color="#0E1015" stop-opacity="1" />
          <stop offset="100%" stop-color="#070709" stop-opacity="1" />
        </radialGradient>
      </defs>
      <rect width="100%" height="100%" fill="url(#studioGlow)" />
    </svg>
  `
  compositeLayers.push({ input: Buffer.from(backdropSvg), top: 0, left: 0 })

  if (extractWidth > 0 && extractHeight > 0) {
    const croppedSubject = await sharp(resizedSubject)
      .extract({
        left: extractLeft,
        top: extractTop,
        width: extractWidth,
        height: extractHeight
      })
      .png()
      .toBuffer()
    compositeLayers.push({ input: croppedSubject, top: pasteTop, left: pasteLeft })
  }

  // Right-side dark gradient fade + bold italic White/Red stacked text
  const textCenterX = Math.round(width * 0.74) + tShiftX
  const hasTwoLines = Boolean(topLine && bottomLine)
  const line1Y = (hasTwoLines ? Math.round(height * 0.45) : Math.round(height * 0.56)) + tShiftY
  const line2Y = line1Y + Math.round(fontSize * 1.06)

  const overlaySvg = `
    <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="rightShade" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stop-color="#09090C" stop-opacity="0.05" />
          <stop offset="44%" stop-color="#09090C" stop-opacity="0.18" />
          <stop offset="62%" stop-color="#09090C" stop-opacity="0.82" />
          <stop offset="80%" stop-color="#09090C" stop-opacity="0.95" />
          <stop offset="100%" stop-color="#09090C" stop-opacity="1.0" />
        </linearGradient>
        <filter id="dropShadow" x="-20%" y="-20%" width="140%" height="140%">
          <feDropShadow dx="0" dy="9" stdDeviation="7" flood-color="#000000" flood-opacity="0.95" />
        </filter>
      </defs>

      <rect width="100%" height="100%" fill="url(#rightShade)" />

      ${topLine ? `
      <text
        x="${textCenterX}"
        y="${line1Y}"
        text-anchor="middle"
        font-family="Impact, 'Arial Black', 'Segoe UI Black', sans-serif"
        font-style="italic"
        font-weight="900"
        font-size="${fontSize}"
        fill="#FFFFFF"
        stroke="#000000"
        stroke-width="15"
        stroke-linejoin="round"
        paint-order="stroke"
        filter="url(#dropShadow)"
      >${escapeXml(topLine)}</text>` : ''}

      ${bottomLine ? `
      <text
        x="${textCenterX}"
        y="${line2Y}"
        text-anchor="middle"
        font-family="Impact, 'Arial Black', 'Segoe UI Black', sans-serif"
        font-style="italic"
        font-weight="900"
        font-size="${fontSize}"
        fill="${safeAccent}"
        stroke="#000000"
        stroke-width="15"
        stroke-linejoin="round"
        paint-order="stroke"
        filter="url(#dropShadow)"
      >${escapeXml(bottomLine)}</text>` : ''}
    </svg>
  `
  compositeLayers.push({ input: Buffer.from(overlaySvg), top: 0, left: 0 })

  const finalBuffer = await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 7, g: 7, b: 9, alpha: 1 }
    }
  })
    .composite(compositeLayers)
    .png({ compressionLevel: 6 })
    .toBuffer()

  fs.mkdirSync(THUMBNAILS_DIR, { recursive: true })
  const label = `${topLine} ${bottomLine}`.trim() || 'thumbnail'
  const fileName = `${Date.now()}-${slugify(label)}.png`
  fs.writeFileSync(path.join(THUMBNAILS_DIR, fileName), finalBuffer)

  // Keep only the 3 most recent thumbnails on disk
  pruneOldThumbnails()

  return {
    fileName,
    localUrl: `/uploads/thumbnails/${encodeURIComponent(fileName)}`,
    mimeType: 'image/png',
    width,
    height,
    dataUrl: `data:image/png;base64,${finalBuffer.toString('base64')}`
  }
}

const listSavedThumbnails = () => {
  if (!fs.existsSync(THUMBNAILS_DIR)) return []
  return fs
    .readdirSync(THUMBNAILS_DIR)
    .filter(f => /\.(png|jpe?g|webp)$/i.test(f))
    .map(fileName => {
      const full = path.join(THUMBNAILS_DIR, fileName)
      const stat = fs.statSync(full)
      return {
        fileName,
        localUrl: `/uploads/thumbnails/${encodeURIComponent(fileName)}`,
        sizeBytes: stat.size,
        createdAt: stat.mtime.toISOString()
      }
    })
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, MAX_SAVED_THUMBNAILS)
}

const deleteSavedThumbnail = (fileName) => {
  const safe = path.basename(String(fileName || ''))
  if (!safe) return false
  const full = path.join(THUMBNAILS_DIR, safe)
  if (!fs.existsSync(full)) return false
  fs.unlinkSync(full)
  return true
}

const renderSubjectPanel = async ({
  imageBuffer,
  panelWidth,
  panelHeight,
  zoom = 1.15,
  offsetX = 0,
  offsetY = 0,
  dramaticGrade = true
}) => {
  const clampedZoom = Math.min(2.5, Math.max(0.5, Number(zoom) || 1.15))
  const shiftX = Math.max(-640, Math.min(640, Math.round(Number(offsetX) || 0)))
  const shiftY = Math.max(-360, Math.min(360, Math.round(Number(offsetY) || 0)))

  const meta = await sharp(imageBuffer).rotate().metadata()
  const srcW = meta.width || 800
  const srcH = meta.height || 800
  const coverScale = Math.max(panelWidth / srcW, panelHeight / srcH)
  const targetW = Math.max(64, Math.round(srcW * coverScale * clampedZoom))
  const targetH = Math.max(64, Math.round(srcH * coverScale * clampedZoom))

  let pipeline = sharp(imageBuffer)
    .rotate()
    .resize(targetW, targetH, { fit: 'inside' })
    .ensureAlpha()

  if (dramaticGrade) {
    pipeline = pipeline
      .modulate({ saturation: 1.18, brightness: 0.96 })
      .linear(1.18, -14)
      .sharpen({ sigma: 1.8, m1: 1.2, m2: 2.5 })
  }

  const resized = await pipeline.png().toBuffer()
  const rMeta = await sharp(resized).metadata()
  const rW = rMeta.width || targetW
  const rH = rMeta.height || targetH

  const rawLeft = Math.round(panelWidth / 2 - rW / 2 + shiftX)
  const rawTop = Math.round(panelHeight / 2 - rH / 2 + shiftY)

  const extractLeft = Math.max(0, -rawLeft)
  const extractTop = Math.max(0, -rawTop)
  const pasteLeft = Math.max(0, rawLeft)
  const pasteTop = Math.max(0, rawTop)
  const extractWidth = Math.min(rW - extractLeft, panelWidth - pasteLeft)
  const extractHeight = Math.min(rH - extractTop, panelHeight - pasteTop)

  const layers = []
  if (extractWidth > 0 && extractHeight > 0) {
    const cropped = await sharp(resized)
      .extract({ left: extractLeft, top: extractTop, width: extractWidth, height: extractHeight })
      .png()
      .toBuffer()
    layers.push({ input: cropped, top: pasteTop, left: pasteLeft })
  }

  return sharp({
    create: {
      width: panelWidth,
      height: panelHeight,
      channels: 4,
      background: { r: 10, g: 10, b: 13, alpha: 1 }
    }
  })
    .composite(layers)
    .png()
    .toBuffer()
}

const buildSplitThumbnail = async ({
  imageBuffer1,
  imageBuffer2,
  line1 = 'THIS IS',
  line2 = 'SO BAD',
  zoom1 = 1.1,
  offsetX1 = 0,
  offsetY1 = 0,
  zoom2 = 1.1,
  offsetX2 = 0,
  offsetY2 = 0,
  textOffsetX = 0,
  textOffsetY = 0,
  textScale = 1,
  line2Color = '#EF1D26',
  showArrow = true,
  arrowX = 640,
  arrowY = 420,
  arrowAngle = -35,
  arrowScale = 1,
  dramaticGrade = true,
  width = 1280,
  height = 720
}) => {
  const halfW = Math.floor(width / 2)
  const leftText = String(line1 || '').trim().toUpperCase()
  const rightText = String(line2 || '').trim().toUpperCase()
  const safeAccent = /^#[0-9A-Fa-f]{6}$/.test(String(line2Color || '')) ? line2Color : '#EF1D26'
  const tShiftX = Math.max(-620, Math.min(620, Math.round(Number(textOffsetX) || 0)))
  const tShiftY = Math.max(-640, Math.min(200, Math.round(Number(textOffsetY) || 0)))
  const tScale = Math.min(1.8, Math.max(0.5, Number(textScale) || 1))
  const aX = Math.max(40, Math.min(width - 40, Math.round(Number(arrowX) || 640)))
  const aY = Math.max(40, Math.min(height - 40, Math.round(Number(arrowY) || 420)))
  const aAngle = Math.max(-180, Math.min(180, Number(arrowAngle) || 0))
  const aScale = Math.min(2.0, Math.max(0.4, Number(arrowScale) || 1))

  const [leftPanel, rightPanel] = await Promise.all([
    renderSubjectPanel({
      imageBuffer: imageBuffer1,
      panelWidth: halfW,
      panelHeight: height,
      zoom: zoom1,
      offsetX: offsetX1,
      offsetY: offsetY1,
      dramaticGrade
    }),
    renderSubjectPanel({
      imageBuffer: imageBuffer2,
      panelWidth: width - halfW,
      panelHeight: height,
      zoom: zoom2,
      offsetX: offsetX2,
      offsetY: offsetY2,
      dramaticGrade
    })
  ])

  const combinedLen = `${leftText} ${rightText}`.trim().length
  const baseFontSize = combinedLen <= 11 ? 132 : combinedLen <= 15 ? 114 : combinedLen <= 20 ? 94 : 78
  const fontSize = Math.round(baseFontSize * tScale)

  // Standardized right-pointing horizontal arrow centered at (0,0), then translated, rotated & scaled
  const arrowSvg = showArrow
    ? `
      <g transform="translate(${aX}, ${aY}) rotate(${aAngle}) scale(${aScale})" filter="url(#arrowShadow)">
        <line x1="-82" y1="0" x2="72" y2="0" stroke="#000000" stroke-width="28" stroke-linecap="round" />
        <polyline points="20,-48 78,0 20,48" fill="none" stroke="#000000" stroke-width="28" stroke-linecap="round" stroke-linejoin="round" />
        <line x1="-82" y1="0" x2="72" y2="0" stroke="#EF1D26" stroke-width="18" stroke-linecap="round" />
        <polyline points="20,-48 78,0 20,48" fill="none" stroke="#EF1D26" stroke-width="18" stroke-linecap="round" stroke-linejoin="round" />
      </g>
    `
    : ''

  const overlaySvg = `
    <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="bottomFade" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stop-color="#000000" stop-opacity="0.0" />
          <stop offset="68%" stop-color="#000000" stop-opacity="0.05" />
          <stop offset="86%" stop-color="#000000" stop-opacity="0.65" />
          <stop offset="100%" stop-color="#000000" stop-opacity="0.92" />
        </linearGradient>
        <filter id="textShadow" x="-20%" y="-20%" width="140%" height="140%">
          <feDropShadow dx="0" dy="8" stdDeviation="6" flood-color="#000000" flood-opacity="0.95" />
        </filter>
        <filter id="arrowShadow" x="-40%" y="-40%" width="180%" height="180%">
          <feDropShadow dx="0" dy="6" stdDeviation="5" flood-color="#000000" flood-opacity="0.85" />
        </filter>
      </defs>

      <!-- Crisp center white split divider -->
      <rect x="${halfW - 6}" y="0" width="12" height="${height}" fill="#FFFFFF" />

      <!-- Bottom dark fade for caption legibility -->
      <rect width="100%" height="100%" fill="url(#bottomFade)" />

      <!-- Draggable / rotatable / scalable red arrow -->
      ${arrowSvg}

      <!-- Movable bold italic caption (White + Red) -->
      <text
        x="${halfW + tShiftX}"
        y="${height - 34 + tShiftY}"
        text-anchor="middle"
        font-family="Impact, 'Arial Black', 'Segoe UI Black', sans-serif"
        font-style="italic"
        font-weight="900"
        font-size="${fontSize}"
        stroke="#000000"
        stroke-width="18"
        stroke-linejoin="round"
        paint-order="stroke"
        filter="url(#textShadow)"
      >${leftText ? `<tspan fill="#FFFFFF">${escapeXml(leftText)}${rightText ? ' ' : ''}</tspan>` : ''}${rightText ? `<tspan fill="${safeAccent}">${escapeXml(rightText)}</tspan>` : ''}</text>
    </svg>
  `

  const finalBuffer = await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 7, g: 7, b: 9, alpha: 1 }
    }
  })
    .composite([
      { input: leftPanel, top: 0, left: 0 },
      { input: rightPanel, top: 0, left: halfW },
      { input: Buffer.from(overlaySvg), top: 0, left: 0 }
    ])
    .png({ compressionLevel: 6 })
    .toBuffer()

  fs.mkdirSync(THUMBNAILS_DIR, { recursive: true })
  const label = `split-${leftText}-${rightText}`.trim() || 'split-thumbnail'
  const fileName = `${Date.now()}-${slugify(label)}.png`
  fs.writeFileSync(path.join(THUMBNAILS_DIR, fileName), finalBuffer)

  pruneOldThumbnails()

  return {
    fileName,
    localUrl: `/uploads/thumbnails/${encodeURIComponent(fileName)}`,
    mimeType: 'image/png',
    width,
    height,
    dataUrl: `data:image/png;base64,${finalBuffer.toString('base64')}`
  }
}

module.exports = {
  DEFAULT_SUBJECT_EFFECT_PROMPT,
  prepareSubject,
  applyAiTeardrop,
  enhancePhotoTo4k,
  buildCommentaryThumbnail,
  buildSplitThumbnail,
  listSavedThumbnails,
  deleteSavedThumbnail,
  pruneOldThumbnails,
  THUMBNAILS_DIR,
  MAX_SAVED_THUMBNAILS
}
