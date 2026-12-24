const { recordLlmUsage } = require('../services/usageTrackerService')

const resolveProvider = () => {
  const explicit = String(process.env.LLM_PROVIDER || '').trim().toLowerCase()
  if (explicit === 'gemini' || (!explicit && process.env.GEMINI_API_KEY)) {
    return {
      provider: 'gemini',
      apiKey: process.env.GEMINI_API_KEY,
      model: process.env.GEMINI_MODEL || 'gemini-2.5-flash'
    }
  }
  if (explicit === 'openai' || (!explicit && process.env.OPENAI_API_KEY)) {
    return {
      provider: 'openai',
      apiKey: process.env.OPENAI_API_KEY,
      model: process.env.OPENAI_MODEL || 'gpt-4o-mini'
    }
  }
  return { provider: null, apiKey: '', model: '' }
}

const toGeminiSchema = (schema) => {
  if (!schema || typeof schema !== 'object') return schema
  const out = {}
  if (schema.type) out.type = String(schema.type).toUpperCase()
  if (schema.description) out.description = schema.description
  if (schema.enum) out.enum = schema.enum
  if (schema.nullable) out.nullable = true
  if (schema.anyOf) {
    const nonNull = schema.anyOf.find(s => s.type !== 'null')
    if (nonNull) {
      Object.assign(out, toGeminiSchema(nonNull))
      out.nullable = true
    }
  }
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

const toCanonicalYouTubeFileUri = (rawUrl = '') => {
  const str = String(rawUrl || '').trim()
  if (!str) return ''
  try {
    const parsed = new URL(str)
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '')
    let id = ''
    if (host === 'youtu.be') {
      id = parsed.pathname.replace(/^\/+/, '').split('/')[0] || ''
    } else if (host === 'youtube.com' || host === 'm.youtube.com') {
      if (parsed.searchParams.get('v')) {
        id = parsed.searchParams.get('v')
      } else {
        const parts = parsed.pathname.split('/').filter(Boolean)
        if (parts[0] === 'shorts' || parts[0] === 'embed' || parts[0] === 'live') {
          id = parts[1] || ''
        }
      }
    }
    return /^[a-zA-Z0-9_-]{11}$/.test(id) ? `https://www.youtube.com/watch?v=${id}` : ''
  } catch {
    return ''
  }
}

const generateStructuredJson = async ({
  systemPrompt,
  userPrompt,
  jsonSchema,
  schemaName = 'script_response',
  temperature = 0.7,
  mediaParts = []
}) => {
  const { provider, apiKey, model } = resolveProvider()

  if (!provider || !apiKey) {
    const err = new Error('No LLM API key configured. Add GEMINI_API_KEY (recommended) or OPENAI_API_KEY to backend/.env and restart the backend.')
    err.statusCode = 400
    throw err
  }

  if (provider === 'gemini') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`
    const validMediaParts = Array.isArray(mediaParts) ? mediaParts.filter(Boolean) : []

    const callGemini = async (parts, timeoutMs) => {
      const body = {
        systemInstruction: {
          parts: [{ text: systemPrompt }]
        },
        contents: [
          {
            role: 'user',
            parts
          }
        ],
        generationConfig: {
          temperature: Number.isFinite(Number(temperature)) ? Number(temperature) : 0.7,
          responseMimeType: 'application/json',
          responseSchema: toGeminiSchema(jsonSchema)
        }
      }

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      })
      const data = await res.json().catch(() => null)
      return { res, data }
    }

    let usedMedia = validMediaParts.length > 0
    let { res, data } = await callGemini(
      usedMedia ? [...validMediaParts, { text: userPrompt }] : [{ text: userPrompt }],
      usedMedia ? 75000 : 45000
    )

    // If Gemini rejects a live YouTube fileUri (private/age-gated/region-locked), fall back cleanly to text-only
    if (!res.ok && usedMedia) {
      usedMedia = false
      const fallback = await callGemini([{ text: userPrompt }], 45000)
      res = fallback.res
      data = fallback.data
    }

    if (!res.ok) {
      const msg = data?.error?.message || `Gemini API error (${res.status})`
      throw new Error(msg)
    }

    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text
    if (!rawText) throw new Error('Gemini returned an empty response.')
    const usage = data?.usageMetadata || {}
    const hasExactTokens = Boolean(usage.promptTokenCount || usage.candidatesTokenCount)
    recordLlmUsage({
      provider,
      model,
      schemaName,
      category: usedMedia ? 'vision' : 'text',
      inputTokens: usage.promptTokenCount || Math.ceil((String(systemPrompt).length + String(userPrompt).length) / 4),
      outputTokens: usage.candidatesTokenCount || Math.ceil(String(rawText).length / 4),
      isEstimate: !hasExactTokens,
      meta: { schemaName, multimodalVideo: usedMedia }
    })
    return {
      data: JSON.parse(rawText),
      provider,
      model,
      multimodalUsed: usedMedia
    }
  }

  // OpenAI compatible structured output
  const baseUrl = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '')
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      temperature: Number.isFinite(Number(temperature)) ? Number(temperature) : 0.7,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ],
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: schemaName,
          strict: true,
          schema: jsonSchema
        }
      }
    }),
    signal: AbortSignal.timeout(45000)
  })

  const data = await res.json().catch(() => null)
  if (!res.ok) {
    const msg = data?.error?.message || `OpenAI API error (${res.status})`
    throw new Error(msg)
  }

  const rawText = data?.choices?.[0]?.message?.content
  if (!rawText) throw new Error('OpenAI returned an empty response.')
  const usage = data?.usage || {}
  const hasExactTokens = Boolean(usage.prompt_tokens || usage.completion_tokens)
  recordLlmUsage({
    provider,
    model,
    schemaName,
    inputTokens: usage.prompt_tokens || Math.ceil((String(systemPrompt).length + String(userPrompt).length) / 4),
    outputTokens: usage.completion_tokens || Math.ceil(String(rawText).length / 4),
    isEstimate: !hasExactTokens,
    meta: { schemaName }
  })
  return {
    data: JSON.parse(rawText),
    provider,
    model
  }
}

module.exports = { generateStructuredJson, resolveProvider, toCanonicalYouTubeFileUri }
