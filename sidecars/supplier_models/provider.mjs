import { createHmac, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { defaultHealthStore, recordFailure, recordSuccess } from './health.mjs'
import { defaultLocalConfigPath } from './i18n.mjs'

const SHARED_STORE = join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools', 'ai-providers.json')
const PROTOCOLS = new Set(['openai', 'openai-responses', 'anthropic', 'gemini'])
const REASONING_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const REASONING_EFFORTS = new Set(REASONING_ORDER)
const REASONING_BUDGETS = { minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 24576, max: 32768 }
const EFFORT_FALLBACK_ORDER = {
  off: ['off'],
  minimal: ['low', 'medium'],
  low: ['minimal', 'medium'],
  medium: ['high', 'low'],
  high: ['xhigh', 'max', 'medium'],
  xhigh: ['max', 'high'],
  max: ['xhigh', 'high'],
}

function cleanReasoning(value) {
  const reasoning = String(value || '').trim().toLowerCase()
  return REASONING_EFFORTS.has(reasoning) ? reasoning : ''
}

export function reasoningBudget(value) {
  return REASONING_BUDGETS[cleanReasoning(value)] || 0
}

function sortEfforts(items) {
  const unique = new Set(items)
  return REASONING_ORDER.filter(effort => unique.has(effort))
}

export function normalizeReasoningEfforts(raw) {
  if (raw === false || raw === null) return []
  if (Array.isArray(raw)) {
    const out = []
    for (const item of raw) {
      const val = cleanReasoning(item)
      if (val) out.push(val)
    }
    return sortEfforts(out)
  }
  if (raw && typeof raw === 'object') {
    const out = []
    for (const [k, v] of Object.entries(raw)) {
      if (v === null || v === false || v === '') continue
      const keyEffort = cleanReasoning(k)
      const valEffort = typeof v === 'string' ? cleanReasoning(v) : ''
      if (keyEffort) out.push(keyEffort)
      else if (valEffort) out.push(valEffort)
    }
    return sortEfforts(out)
  }
  return null
}

export function inferReasoningEfforts(model, protocol = 'openai') {
  const m = String(model || '').trim().toLowerCase()
  if (/^dm-auto-model\//.test(m)) return []
  if (/(?:^|[\/_-])(?:gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-3\.5|deepseek-chat|claude-3(?:\.5)?-(?:haiku|sonnet|opus)|ernie-4\.5|qwen2\.5|llama-3(?:\.\d)?)\b/.test(m)
    && !/reasoner|thinking|\br1\b/.test(m)) {
    return []
  }
  if (/(?:^|[\/_-])qwen[-_.]?4\b/.test(m)) return ['off', 'low', 'high', 'xhigh']
  if (/(?:^|[\/_-])qwen[-_.]?3/.test(m)) return ['off', 'low', 'medium', 'high', 'max']
  if (/(?:^|[\/_-])kimi[-_.]?k/.test(m)) return ['low', 'medium', 'high']
  if (/(?:^|[\/_-])deepseek[-_.]?(?:v4|r1|reasoner)/.test(m)) return ['minimal', 'low', 'medium', 'high', 'max']
  if (/(?:^|[\/_-])glm[-_.]?(?:5|4\.5|z1)/.test(m)) return ['minimal', 'low', 'medium', 'high', 'max']
  if (/(?:^|[\/_-])hy4/.test(m)) return ['minimal', 'low', 'medium', 'high', 'max']
  if (/(?:^|[\/_-])o[134](?:[-_.]|$)/.test(m)) return ['low', 'medium', 'high']
  if (/(?:^|[\/_-])gpt-5/.test(m)) return ['minimal', 'low', 'medium', 'high']
  if (/(?:^|[\/_-])claude[-_.]?(?:3\.7|4|sonnet-4|opus-4)/.test(m) || protocol === 'anthropic') {
    return ['low', 'medium', 'high', 'max']
  }
  if (/(?:^|[\/_-])gemini[-_.]?[234]/.test(m) || protocol === 'gemini') {
    return ['minimal', 'low', 'medium', 'high']
  }
  return ['low', 'medium', 'high', 'xhigh']
}

function hasExplicitReasoningConfig(provider, model = provider?.model) {
  return (
    provider?.meta?.reasoningEfforts !== undefined
    || provider?.modelMeta?.[model]?.reasoningEfforts !== undefined
    || provider?.reasoningEfforts !== undefined
  )
}

export function modelReasoningEfforts(provider, model = provider?.model) {
  const metaRaw = provider?.meta?.reasoningEfforts !== undefined
    ? provider.meta.reasoningEfforts
    : provider?.modelMeta?.[model]?.reasoningEfforts
  if (metaRaw !== undefined) return normalizeReasoningEfforts(metaRaw) ?? []
  if (provider?.reasoningEfforts !== undefined) return normalizeReasoningEfforts(provider.reasoningEfforts) ?? []
  return inferReasoningEfforts(model, provider?.protocol)
}

export function resolveEffortForModel(provider, reasoning) {
  const effort = cleanReasoning(reasoning)
  if (!effort) return ''
  if (!hasExplicitReasoningConfig(provider, provider?.model)) return effort
  const allowed = modelReasoningEfforts(provider, provider?.model)
  if (!allowed.length) return ''
  if (allowed.includes(effort)) return effort
  const candidates = EFFORT_FALLBACK_ORDER[effort] || []
  return candidates.find(candidate => allowed.includes(candidate)) || ''
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

function cleanProvider(raw) {
  if (!raw || typeof raw !== 'object') return null
  const protocol = String(raw.protocol || raw.provider || '').trim().toLowerCase()
  if (!PROTOCOLS.has(protocol)) return null
  const baseUrl = String(raw.baseUrl || '').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(baseUrl)) return null
  const id = String(raw.id || '').trim()
  const name = String(raw.name || id).trim()
  const models = Array.isArray(raw.models) ? raw.models.map(String).map(s => s.trim()).filter(Boolean) : []
  if (!id || !name || !models.length) return null
  const maxTokens = Number(raw.maxTokens ?? raw.max_tokens)
  const modelMeta = raw.modelMeta && typeof raw.modelMeta === 'object' && !Array.isArray(raw.modelMeta)
    ? raw.modelMeta
    : undefined
  const reasoningEfforts = raw.reasoningEfforts !== undefined
    ? (normalizeReasoningEfforts(raw.reasoningEfforts) ?? [])
    : undefined
  const sessionAffinityHeader = typeof raw.sessionAffinityHeader === 'boolean' ? raw.sessionAffinityHeader : undefined
  const promptCacheKey = typeof raw.promptCacheKey === 'boolean' ? raw.promptCacheKey : undefined
  const protocolHistory = typeof raw.protocolHistory === 'boolean' ? raw.protocolHistory : undefined
  return {
    id,
    name,
    protocol,
    baseUrl,
    apiKey: String(raw.apiKey || '').trim(),
    models: [...new Set(models)],
    ...(Number.isFinite(maxTokens) && maxTokens > 0 ? { maxTokens: Math.floor(maxTokens) } : {}),
    ...(modelMeta ? { modelMeta } : {}),
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
    ...(sessionAffinityHeader !== undefined ? { sessionAffinityHeader } : {}),
    ...(promptCacheKey !== undefined ? { promptCacheKey } : {}),
    ...(protocolHistory !== undefined ? { protocolHistory } : {}),
  }
}

export function loadCatalog({
  localStore = defaultLocalConfigPath(),
  sharedStore = process.env.AGY_SUPPLIER_SHARED_STORE || SHARED_STORE,
} = {}) {
  const shared = readJson(sharedStore)
  const local = readJson(localStore)
  const excludeSharedAll = Boolean(local?.excludeSharedAll)
  const excludeSharedIds = new Set(
    (Array.isArray(local?.excludeSharedIds) ? local.excludeSharedIds : [])
      .map(s => String(s || '').trim())
      .filter(Boolean),
  )
  const excludeRefs = new Set(
    (Array.isArray(local?.excludeRefs) ? local.excludeRefs : [])
      .map(s => String(s || '').trim())
      .filter(Boolean),
  )
  const merged = new Map()
  if (!excludeSharedAll) {
    for (const raw of shared?.providers || []) {
      const provider = cleanProvider(raw)
      if (!provider || excludeSharedIds.has(provider.id)) continue
      merged.set(provider.id, provider)
    }
  }
  for (const raw of local?.providers || []) {
    const provider = cleanProvider(raw)
    if (!provider) continue
    const previous = merged.get(provider.id)
    const next = previous ? { ...previous, ...provider, models: provider.models } : provider
    const hasExplicitMax = raw && typeof raw === 'object' && ('maxTokens' in raw || 'max_tokens' in raw)
    if (hasExplicitMax && !provider.maxTokens) delete next.maxTokens
    merged.set(provider.id, next)
  }
  const list = [...merged.values()]
  if (!excludeRefs.size) return list
  return list
    .map(p => ({ ...p, models: p.models.filter(m => !excludeRefs.has(`${p.id}::${m}`)) }))
    .filter(p => p.models.length > 0)
}

export function publicCatalog(providers = loadCatalog()) {
  return providers.map(p => ({
    id: p.id,
    name: p.name,
    protocol: p.protocol,
    models: p.models.map(model => ({
      ref: `${p.id}::${model}`,
      label: `${p.name} / ${model}`,
      provider: p.name,
      model,
      reasoningEfforts: modelReasoningEfforts(p, model),
    })),
  }))
}

export function findModel(ref, providers = loadCatalog()) {
  const value = String(ref || '')
  const sep = value.indexOf('::')
  if (sep < 1) throw new Error('invalid model reference')
  const providerId = value.slice(0, sep)
  const model = value.slice(sep + 2)
  const provider = providers.find(p => p.id === providerId)
  if (!provider) throw new Error(`provider not found: ${providerId}`)
  if (!provider.models.includes(model)) throw new Error(`model not found: ${model}`)
  const meta = provider.modelMeta?.[model]
  const hasExplicitMetaMax = Boolean(meta && typeof meta === 'object' && ('maxTokens' in meta || 'max_tokens' in meta))
  const metaMaxTokens = Number(meta?.maxTokens ?? meta?.max_tokens)
  const out = {
    ...provider,
    model,
    reasoningEfforts: modelReasoningEfforts({ ...provider, meta }, model),
    ...(meta && typeof meta === 'object' ? { meta } : {}),
  }
  if (hasExplicitMetaMax) {
    if (Number.isFinite(metaMaxTokens) && metaMaxTokens > 0) out.maxTokens = Math.floor(metaMaxTokens)
    else delete out.maxTokens
  }
  return out
}

function originPathname(baseUrl) {
  try {
    return new URL(baseUrl).pathname.replace(/\/+$/, '')
  } catch {
    return ''
  }
}

const anonymousSessionKey = randomBytes(32)
const unsupportedCacheFields = new Map()
const MAX_CAPABILITY_CACHE = 200

function cacheCapabilityKey(provider) {
  return `${provider?.protocol || ''}|${String(provider?.baseUrl || '').trim()}|${String(provider?.model || '').trim()}`
}

function getUnsupportedCacheFields(provider) {
  return unsupportedCacheFields.get(cacheCapabilityKey(provider)) || null
}

function recordUnsupportedCacheFields(provider, fields) {
  if (!Array.isArray(fields) || !fields.length) return
  const key = cacheCapabilityKey(provider)
  let set = unsupportedCacheFields.get(key)
  if (!set) {
    if (unsupportedCacheFields.size >= MAX_CAPABILITY_CACHE) {
      const oldest = unsupportedCacheFields.keys().next().value
      if (oldest !== undefined) unsupportedCacheFields.delete(oldest)
    }
    set = new Set()
    unsupportedCacheFields.set(key, set)
  }
  for (const field of fields) set.add(field)
}

export function clearCacheFieldCapabilitiesForTest() {
  unsupportedCacheFields.clear()
}

function shouldIncludeAnthropicCacheControl(provider) {
  if (process.env.AGY_SUPPLIER_ANTHROPIC_CACHE === '0') return false
  if (getUnsupportedCacheFields(provider)?.has('cache_control')) return false
  return true
}

function hasAnthropicCacheControl(body) {
  if (!body || typeof body !== 'object') return false
  if (Array.isArray(body.system) && body.system.some(b => b && typeof b === 'object' && 'cache_control' in b)) return true
  if (Array.isArray(body.tools) && body.tools.some(t => t && typeof t === 'object' && 'cache_control' in t)) return true
  if (Array.isArray(body.messages) && body.messages.some(m => (
    Array.isArray(m?.content) && m.content.some(b => b && typeof b === 'object' && 'cache_control' in b)
  ))) return true
  return false
}

function stripCacheControlFromItem(item) {
  if (!item || typeof item !== 'object' || !('cache_control' in item)) return item
  const { cache_control: _cc, ...rest } = item
  return rest
}

function stripAnthropicCacheControl(body) {
  const next = { ...body }
  if (Array.isArray(body.system)) {
    if (body.system.length === 1 && body.system[0]?.type === 'text' && typeof body.system[0].text === 'string') {
      next.system = body.system[0].text
    } else {
      next.system = body.system.map(stripCacheControlFromItem)
    }
  }
  if (Array.isArray(body.tools)) {
    next.tools = body.tools.map(stripCacheControlFromItem)
  }
  if (Array.isArray(body.messages)) {
    next.messages = body.messages.map(m => (
      Array.isArray(m?.content) ? { ...m, content: m.content.map(stripCacheControlFromItem) } : m
    ))
  }
  return next
}

function detectRejectedCacheFields(status, errText, body) {
  if ((status !== 400 && status !== 422) || !body || typeof body !== 'object') return []
  const msg = String(errText || '')
  const rejected = []
  if (Object.prototype.hasOwnProperty.call(body, 'prompt_cache_key') && /\bprompt_cache_key\b/i.test(msg)) {
    rejected.push('prompt_cache_key')
  }
  if (Object.prototype.hasOwnProperty.call(body, 'stream_options') && /\bstream_options\b/i.test(msg)) {
    rejected.push('stream_options')
  }
  if (hasAnthropicCacheControl(body) && /\bcache_control\b/i.test(msg)) {
    rejected.push('cache_control')
  }
  return rejected
}

async function fetchWithCacheFieldFallback(url, { headers, body, signal, provider }) {
  let reqBody = body && typeof body === 'object' ? { ...body } : body
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(reqBody),
      signal,
    })
    if (res.ok) return { res, errText: '' }
    const errText = await res.text().catch(() => '')
    const rejected = attempt < 2 ? detectRejectedCacheFields(res.status, errText, reqBody) : []
    if (!rejected.length) return { res, errText }
    recordUnsupportedCacheFields(provider, rejected)
    reqBody = { ...reqBody }
    for (const field of rejected) {
      if (field === 'cache_control') reqBody = stripAnthropicCacheControl(reqBody)
      else delete reqBody[field]
    }
  }
}

function openCodeHeaders(url, provider, sessionId) {
  const target = new URL(url)
  if (target.origin !== 'https://opencode.ai'
    || !/^\/(?:inference|zen)\/go\//i.test(target.pathname)
    || !/(?:\/chat\/completions|\/responses|\/messages|:(?:streamGenerateContent|generateContent))$/i.test(target.pathname)) return {}
  const id = String(sessionId || '').trim()
  const token = id
    ? createHmac('sha256', provider.apiKey || anonymousSessionKey).update('agy-supplier-models\0' + id).digest('hex').slice(0, 32)
    : randomBytes(16).toString('hex')
  return { 'x-opencode-session': 'ses_' + token }
}

function sanitizeSessionId(raw) {
  const clean = String(raw || '').trim()
  if (!clean) return ''
  return clean.replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 128)
}

function deriveScopedSessionId(provider, sessionId) {
  const clean = sanitizeSessionId(sessionId)
  if (!clean) return ''
  const digest = createHmac('sha256', provider?.apiKey || anonymousSessionKey)
    .update(`agy-supplier-models:session\0${provider?.protocol || ''}\0${String(provider?.baseUrl || '').trim()}\0${clean}`)
    .digest('hex')
    .slice(0, 32)
  return `agy_${digest}`
}

function resolvePromptCacheKey(provider, sessionId) {
  if (provider?.promptCacheKey === false || process.env.AGY_SUPPLIER_PROMPT_CACHE_KEY === '0') return ''
  if (getUnsupportedCacheFields(provider)?.has('prompt_cache_key')) return ''
  return deriveScopedSessionId(provider, sessionId)
}

function shouldIncludeStreamOptions(provider) {
  if (process.env.AGY_SUPPLIER_STREAM_OPTIONS === '0') return false
  if (getUnsupportedCacheFields(provider)?.has('stream_options')) return false
  return true
}

function isAnthropicCacheableBlock(block) {
  if (!block || typeof block !== 'object') return false
  if (block.type === 'thinking' || block.type === 'redacted_thinking') return false
  if (block.type === 'text' && !block.text) return false
  return true
}

function anthropicSystemBlocks(system) {
  const text = typeof system === 'string' ? system : ''
  if (!text) return undefined
  return [{ type: 'text', text, cache_control: { type: 'ephemeral' } }]
}

function applyAnthropicCacheBreakpoints(messages, usedBreakpoints = 0) {
  const list = Array.isArray(messages) ? messages : []
  if (!list.length || usedBreakpoints >= 4) return list
  const targetIdx = list.length >= 2 ? list.length - 2 : list.length - 1
  const target = list[targetIdx]
  if (!target || typeof target !== 'object') return list
  let nextTarget = target
  if (typeof target.content === 'string' && target.content.length > 0) {
    nextTarget = {
      ...target,
      content: [{ type: 'text', text: target.content, cache_control: { type: 'ephemeral' } }],
    }
  } else if (Array.isArray(target.content) && target.content.length > 0) {
    const blocks = target.content.slice()
    let lastIdx = -1
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (isAnthropicCacheableBlock(blocks[i])) { lastIdx = i; break }
    }
    if (lastIdx >= 0) {
      blocks[lastIdx] = { ...blocks[lastIdx], cache_control: { type: 'ephemeral' } }
      nextTarget = { ...target, content: blocks }
    }
  }
  if (nextTarget === target) return list
  const out = list.slice()
  out[targetIdx] = nextTarget
  return out
}

export function extractCacheUsage(payload) {
  if (!payload || typeof payload !== 'object') return null
  const u = payload.usage || payload.response?.usage || payload.message?.usage || payload.usageMetadata
  if (!u || typeof u !== 'object') return null
  const out = {}
  if (typeof u.input_tokens === 'number') out.inputTokens = u.input_tokens
  if (typeof u.prompt_tokens === 'number') out.inputTokens = u.prompt_tokens
  if (typeof u.promptTokenCount === 'number') out.inputTokens = u.promptTokenCount
  if (typeof u.output_tokens === 'number') out.outputTokens = u.output_tokens
  if (typeof u.completion_tokens === 'number') out.outputTokens = u.completion_tokens
  if (typeof u.candidatesTokenCount === 'number') out.outputTokens = u.candidatesTokenCount
  if (typeof u.cache_read_input_tokens === 'number') out.cacheReadInputTokens = u.cache_read_input_tokens
  if (typeof u.cache_creation_input_tokens === 'number') out.cacheCreationInputTokens = u.cache_creation_input_tokens
  const cached = u.prompt_tokens_details?.cached_tokens
    ?? u.input_tokens_details?.cached_tokens
    ?? u.cached_tokens
    ?? u.prompt_cache_hit_tokens
  if (typeof cached === 'number') out.cachedTokens = cached
  if (typeof u.cachedContentTokenCount === 'number') out.cachedContentTokenCount = u.cachedContentTokenCount
  return Object.keys(out).length ? out : null
}

function mergeUsage(prev, next) {
  if (!next) return prev
  if (!prev) return { ...next }
  const out = { ...prev }
  for (const [k, v] of Object.entries(next)) {
    if (typeof v === 'number' && (v > 0 || !(typeof out[k] === 'number' && out[k] > 0))) {
      out[k] = v
    }
  }
  return out
}

export function endpointFor(provider, { sessionId = '' } = {}) {
  const baseUrl = String(provider.baseUrl || '').replace(/\/+$/, '')
  let url = ''
  if (provider.protocol === 'openai') {
    if (/\/chat\/completions$/i.test(baseUrl)) url = baseUrl
    else url = originPathname(baseUrl) === '' ? `${baseUrl}/v1/chat/completions` : `${baseUrl}/chat/completions`
  } else if (provider.protocol === 'openai-responses') {
    if (/\/responses$/i.test(baseUrl)) url = baseUrl
    else url = originPathname(baseUrl) === '' ? `${baseUrl}/v1/responses` : `${baseUrl}/responses`
  } else if (provider.protocol === 'anthropic') {
    if (/\/v1\/messages$/i.test(baseUrl)) url = baseUrl
    else url = `${baseUrl.replace(/\/v1$/i, '')}/v1/messages`
  } else {
    if (/:(?:streamGenerateContent|generateContent)$/i.test(baseUrl)) {
      url = /[?&]alt=sse(?:&|$)/i.test(baseUrl) ? baseUrl : `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}alt=sse`
    } else {
      url = `${baseUrl.replace(/\/v1(?:beta)?(?:\/models)?$/i, '')}/v1beta/models/${encodeURIComponent(provider.model)}:streamGenerateContent?alt=sse`
    }
  }
  return {
    url,
    headers: {
      ...openCodeHeaders(url, provider, sessionId),
      'content-type': 'application/json',
      accept: 'text/event-stream',
      ...(provider.apiKey ? (
        provider.protocol === 'anthropic' ? { 'x-api-key': provider.apiKey }
        : provider.protocol === 'gemini' ? { 'x-goog-api-key': provider.apiKey }
        : { authorization: `Bearer ${provider.apiKey}` }
      ) : {}),
      ...(provider.protocol === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {}),
      ...(provider.sessionAffinityHeader !== false && process.env.AGY_SUPPLIER_SESSION_HEADER !== '0'
        ? (() => {
          const scopedSession = deriveScopedSessionId(provider, sessionId)
          return scopedSession ? { 'x-session-id': scopedSession } : {}
        })()
        : {}),
    },
  }
}

const DATA_IMAGE_PREFIX_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,/i
const MAX_IMAGES_PER_MESSAGE = 4
const MAX_IMAGE_DATA_URL_CHARS = 5_600_000
const MAX_TOTAL_IMAGE_CHARS = 12_000_000

export function cleanImages(images) {
  if (!Array.isArray(images) || !images.length) return []
  const out = []
  let totalChars = 0
  for (const item of images) {
    if (out.length >= MAX_IMAGES_PER_MESSAGE) break
    const rawUrl = typeof item === 'string' ? item : String(item?.dataUrl || item?.url || '')
    const trimmed = rawUrl.trim()
    if (!trimmed || trimmed.length > MAX_IMAGE_DATA_URL_CHARS) continue
    const match = trimmed.match(DATA_IMAGE_PREFIX_RE)
    if (!match) continue
    const mimeType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase()
    const base64 = trimmed.slice(match[0].length).replace(/\s+/g, '')
    if (base64.length < 4 || /[^A-Za-z0-9+/=]/.test(base64)) continue
    const padIdx = base64.indexOf('=')
    if (padIdx !== -1 && /[^=]/.test(base64.slice(padIdx))) continue
    const dataUrl = `data:${mimeType};base64,${base64}`
    if (totalChars + dataUrl.length > MAX_TOTAL_IMAGE_CHARS) break
    totalChars += dataUrl.length
    out.push({ mimeType, base64, dataUrl })
  }
  return out
}

export function formatProtocolMessages(messages, protocol) {
  const normalized = normalizeMessages(messages, protocol)
  if (protocol === 'openai') {
    return normalized.map(m => {
      if (!m.images?.length) return { role: m.role, content: m.content }
      const parts = []
      if (m.content) parts.push({ type: 'text', text: m.content })
      for (const img of m.images) parts.push({ type: 'image_url', image_url: { url: img.dataUrl } })
      return { role: m.role, content: parts }
    })
  }
  if (protocol === 'openai-responses') {
    return normalized.map(m => {
      if (!m.images?.length) return { role: m.role, content: m.content }
      const parts = []
      if (m.content) parts.push({ type: 'input_text', text: m.content })
      for (const img of m.images) parts.push({ type: 'input_image', image_url: img.dataUrl })
      return { role: m.role, content: parts }
    })
  }
  if (protocol === 'anthropic') {
    return normalized.map(m => {
      if (!m.images?.length) return { role: m.role, content: m.content }
      const parts = m.images.map(img => ({
        type: 'image',
        source: { type: 'base64', media_type: img.mimeType, data: img.base64 },
      }))
      if (m.content) parts.push({ type: 'text', text: m.content })
      return { role: m.role, content: parts }
    })
  }
  return normalized.map(m => {
    const parts = []
    if (m.images?.length) {
      for (const img of m.images) parts.push({ inlineData: { mimeType: img.mimeType, data: img.base64 } })
    }
    if (m.content) parts.push({ text: m.content })
    return { role: m.role === 'assistant' ? 'model' : 'user', parts }
  })
}

export function normalizeMessages(messages, protocol) {
  const cleaned = (Array.isArray(messages) ? messages : [])
    .map(m => {
      const images = cleanImages(m?.images)
      return {
        role: m?.role === 'assistant' ? 'assistant' : 'user',
        content: String(m?.content || '').trim(),
        ...(images.length ? { images } : {}),
      }
    })
    .filter(m => m.content || m.images?.length)
  if (protocol !== 'anthropic' && protocol !== 'gemini') return cleaned
  const out = []
  for (const msg of cleaned) {
    if (!out.length && msg.role === 'assistant') continue
    const prev = out[out.length - 1]
    if (prev && prev.role === msg.role) {
      if (msg.content) prev.content = prev.content ? `${prev.content}\n\n${msg.content}` : msg.content
      if (msg.images?.length) prev.images = [...(prev.images || []), ...msg.images].slice(0, MAX_IMAGES_PER_MESSAGE)
    } else {
      out.push({ ...msg, ...(msg.images ? { images: [...msg.images] } : {}) })
    }
  }
  return out
}

function bodyFor(provider, messages, system, reasoning = '', { sessionId = '' } = {}) {
  const effort = resolveEffortForModel(provider, reasoning)
  const budget = reasoningBudget(effort)
  const formatted = formatProtocolMessages(messages, provider.protocol)
  const cacheKey = resolvePromptCacheKey(provider, sessionId)
  if (provider.protocol === 'openai') {
    return {
      model: provider.model,
      messages: [...(system ? [{ role: 'system', content: system }] : []), ...formatted],
      stream: true,
      ...(shouldIncludeStreamOptions(provider) ? { stream_options: { include_usage: true } } : {}),
      ...(cacheKey ? { prompt_cache_key: cacheKey } : {}),
      ...(provider.maxTokens ? { max_tokens: provider.maxTokens } : {}),
      ...(effort ? { reasoning_effort: effort } : {}),
    }
  }
  if (provider.protocol === 'openai-responses') {
    return {
      model: provider.model,
      instructions: system || undefined,
      input: formatted,
      stream: true,
      max_output_tokens: provider.maxTokens || 8192,
      ...(cacheKey ? { prompt_cache_key: cacheKey } : {}),
      ...(effort && effort !== 'off' ? { reasoning: { effort, summary: 'auto' } } : {}),
    }
  }
  if (provider.protocol === 'anthropic') {
    const baseMax = provider.maxTokens || 8192
    const useCacheControl = shouldIncludeAnthropicCacheControl(provider)
    const sysBlocks = useCacheControl ? anthropicSystemBlocks(system) : (typeof system === 'string' && system ? system : undefined)
    const anthMessages = useCacheControl ? applyAnthropicCacheBreakpoints(formatted, sysBlocks ? 1 : 0) : formatted
    return {
      model: provider.model,
      system: sysBlocks,
      messages: anthMessages,
      stream: true,
      max_tokens: budget ? Math.max(baseMax, budget + 4096) : baseMax,
      ...(budget ? { temperature: 1, thinking: { type: 'enabled', budget_tokens: budget } } : {}),
    }
  }
  const thinkingConfig = effort === 'off'
    ? { thinkingBudget: 0 }
    : (budget ? { thinkingBudget: budget, includeThoughts: true } : null)
  return {
    contents: formatted,
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    generationConfig: {
      maxOutputTokens: provider.maxTokens || 8192,
      ...(thinkingConfig ? { thinkingConfig } : {}),
    },
  }
}

export function buildRequestBody(provider, messages, system = '', reasoning = '', options = {}) {
  return bodyFor(provider, messages, system, reasoning, options)
}

function textFrom(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(part => typeof part === 'string' ? part : (part?.text || '')).join('')
  return ''
}

function responseIncomplete(payload) {
  const response = payload?.response || payload
  if (payload?.type !== 'response.incomplete' && response?.status !== 'incomplete') return ''
  return String(response.incomplete_details?.reason || 'incomplete')
}

function rejectTruncatedResponseCalls(reason, ...outputs) {
  if (reason === 'max_output_tokens' && outputs.some(items => items.some(item => item?.type === 'function_call'))) {
    throw new Error('供应商达到长度限制，未完成工具调用。')
  }
}

export function extractError(provider, payload) {
  if (!payload || typeof payload !== 'object') return ''
  if (payload.error) {
    if (typeof payload.error === 'string') return payload.error
    return String(payload.error.message || payload.error.type || JSON.stringify(payload.error))
  }
  if (provider.protocol === 'openai-responses') {
    const incomplete = responseIncomplete(payload)
    if (incomplete && incomplete !== 'max_output_tokens') return '供应商在响应完成前已停止。'
    if (payload.type === 'response.failed') {
      return String(payload.response?.error?.message || payload.response?.error?.code || '响应失败 (response.failed)')
    }
    if (payload.type === 'error') {
      return String(payload.message || payload.error?.message || '流式响应错误')
    }
  }
  if (provider.protocol === 'anthropic' && payload.type === 'error') {
    return String(payload.error?.message || payload.error?.type || 'Anthropic 流式错误')
  }
  const hasStandardField = 'choices' in payload || 'candidates' in payload || 'content' in payload || 'output' in payload || 'output_text' in payload || 'type' in payload
  if (!hasStandardField && ((payload.code !== undefined && payload.code !== 0 && payload.code !== 200) || payload.status === 'error')) {
    const msg = payload.msg || payload.message
    if (msg) return String(msg)
  }
  return ''
}

export function extractReasoning(provider, payload) {
  if (!payload) return ''
  if (provider.protocol === 'openai') {
    const delta = payload?.choices?.[0]?.delta
    const message = payload?.choices?.[0]?.message
    return textFrom(
      delta?.reasoning_content ?? delta?.reasoning ?? delta?.thinking ?? delta?.reasoning_details
      ?? message?.reasoning_content ?? message?.reasoning ?? message?.thinking ?? message?.reasoning_details,
    )
  }
  if (provider.protocol === 'openai-responses') {
    if (payload?.type === 'response.reasoning_summary_text.delta' || payload?.type === 'response.reasoning_text.delta') {
      return typeof payload.delta === 'string' ? payload.delta : textFrom(payload.delta)
    }
    if (Array.isArray(payload?.output)) {
      return payload.output
        .filter(item => item && item.type === 'reasoning')
        .flatMap(item => [
          ...(Array.isArray(item.summary) ? item.summary.map(s => s?.text || '') : []),
          ...(Array.isArray(item.content) ? item.content.map(c => c?.text || '') : []),
        ])
        .join('')
    }
    return ''
  }
  if (provider.protocol === 'anthropic') {
    if (payload?.type === 'content_block_delta' && payload?.delta?.type === 'thinking_delta') return textFrom(payload.delta.thinking)
    if (Array.isArray(payload?.content)) {
      return payload.content.filter(b => b && b.type === 'thinking').map(b => b.thinking || b.text || '').join('')
    }
    return ''
  }
  const items = Array.isArray(payload) ? payload : [payload]
  return items.map(item => {
    const parts = item?.candidates?.[0]?.content?.parts
    if (!Array.isArray(parts)) return ''
    return parts.filter(part => part && part.thought === true).map(part => part.text || '').join('')
  }).join('')
}

export function extractDelta(provider, payload, { streaming = true } = {}) {
  if (!payload) return ''
  if (provider.protocol === 'openai') {
    if (streaming) return textFrom(payload?.choices?.[0]?.delta?.content ?? payload?.choices?.[0]?.message?.content)
    return textFrom(payload?.choices?.[0]?.message?.content)
  }
  if (provider.protocol === 'openai-responses') {
    if (streaming) {
      return payload?.type === 'response.output_text.delta' ? (payload.delta || '') : ''
    }
    const direct = textFrom(payload?.output_text)
    if (direct) return direct
    return (payload?.output || [])
      .flatMap(i => (i?.content || []).filter(c => c?.type === 'output_text' || c?.type === 'text').map(c => c.text || ''))
      .join('')
  }
  if (provider.protocol === 'anthropic') {
    if (streaming) {
      return (payload?.type === 'content_block_delta' && payload?.delta?.type === 'text_delta') ? (payload.delta.text || '') : ''
    }
    return (payload?.content || []).filter(b => b && b.type === 'text').map(b => b.text || '').join('')
  }
  const items = Array.isArray(payload) ? payload : [payload]
  return items.map(item => {
    const parts = item?.candidates?.[0]?.content?.parts
    if (!Array.isArray(parts)) return ''
    return parts.filter(p => p && p.thought !== true).map(p => p.text || '').join('')
  }).join('')
}

function requireCompleteResponse(provider, payload) {
  if (provider.protocol === 'openai-responses' && responseIncomplete(payload) === 'max_output_tokens') {
    throw new Error('响应已达到长度限制，请继续提问或缩小请求范围。')
  }
}

function createThinkSplitter(emitReasoning, emitDelta) {
  let mode = 'init' // 'init' | 'thinking' | 'after' | 'passthrough'
  let buf = ''
  const OPEN = '<think>'
  const CLOSE = '</think>'

  const pushThinkingTailSafe = () => {
    while (true) {
      const idx = buf.indexOf(CLOSE)
      if (idx !== -1) {
        const thought = buf.slice(0, idx)
        if (thought) emitReasoning(thought)
        const rest = buf.slice(idx + CLOSE.length).replace(/^\r?\n/, '')
        buf = ''
        mode = 'after'
        if (rest) emitDelta(rest)
        return
      }
      if (buf.length > CLOSE.length - 1) {
        const safe = buf.slice(0, buf.length - (CLOSE.length - 1))
        buf = buf.slice(buf.length - (CLOSE.length - 1))
        if (safe) emitReasoning(safe)
      }
      return
    }
  }

  return {
    push(chunk) {
      if (!chunk) return
      if (mode === 'passthrough' || mode === 'after') {
        emitDelta(chunk)
        return
      }
      buf += chunk
      if (mode === 'init') {
        const trimmed = buf.replace(/^\s+/, '')
        if (!trimmed) return
        if (trimmed.length < OPEN.length) {
          if (OPEN.startsWith(trimmed)) return
          mode = 'passthrough'
          const out = buf
          buf = ''
          emitDelta(out)
          return
        }
        if (trimmed.startsWith(OPEN)) {
          mode = 'thinking'
          buf = trimmed.slice(OPEN.length).replace(/^\r?\n/, '')
          pushThinkingTailSafe()
          return
        }
        mode = 'passthrough'
        const out = buf
        buf = ''
        emitDelta(out)
        return
      }
      pushThinkingTailSafe()
    },
    end() {
      if (!buf) return
      if (mode === 'thinking') emitReasoning(buf)
      else emitDelta(buf)
      buf = ''
    },
    isActive() {
      return mode === 'thinking' || mode === 'after'
    },
  }
}

export async function streamCompletion({
  ref,
  sessionId = '',
  messages,
  system,
  reasoning = '',
  onDelta,
  onReasoning,
  onActivity,
  onConnected,
  onKeepalive,
  onUsage,
  keepaliveTimeoutMs = 420_000,
  signal,
  providers = loadCatalog(),
}) {
  const provider = findModel(ref, providers)
  const { url, headers } = endpointFor(provider, { sessionId })
  const startedAt = Date.now()
  const { res, errText } = await fetchWithCacheFieldFallback(url, {
    headers,
    body: bodyFor(provider, messages, system, reasoning, { sessionId }),
    signal,
    provider,
  })
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${errText.slice(0, 500)}`)
  }
  onConnected?.()
  const contentType = (res.headers.get('content-type') || '').toLowerCase()
  let full = ''
  let reasoningFull = ''
  let receivedPayload = false
  let keepaliveCount = 0
  const emit = text => { if (text) { receivedPayload = true; full += text; onDelta?.(text, full) } }
  const emitReasoning = text => { if (text) { receivedPayload = true; reasoningFull += text; onReasoning?.(text, reasoningFull) } }

  if (!contentType.includes('text/event-stream')) {
    const data = await res.json()
    const items = Array.isArray(data) ? data : [data]
    for (const item of items) {
      const errMsg = extractError(provider, item)
      if (errMsg) throw new Error(errMsg)
      requireCompleteResponse(provider, item)
    }
    let usage = null
    for (const item of items) {
      usage = mergeUsage(usage, extractCacheUsage(item))
      emitReasoning(extractReasoning(provider, item))
      emit(extractDelta(provider, item, { streaming: false }))
    }
    if (usage) onUsage?.(usage)
    if (!full && !reasoningFull) {
      throw new Error('供应商返回空内容（可能触发拦截、配额不足或接口格式不兼容）')
    }
    return full
  }

  const splitter = provider.protocol === 'openai' ? createThinkSplitter(emitReasoning, emit) : null
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let dataLines = []
  let firstChunk = true
  let scUsage = null

  const flush = () => {
    if (!dataLines.length) return
    const raw = dataLines.join('\n').trim()
    dataLines = []
    if (!raw || raw === '[DONE]') return
    let payload
    try {
      payload = JSON.parse(raw)
    } catch {
      return
    }
    const errMsg = extractError(provider, payload)
    if (errMsg) throw new Error(errMsg)
    requireCompleteResponse(provider, payload)
    const u = extractCacheUsage(payload)
    if (u) {
      scUsage = mergeUsage(scUsage, u)
      onUsage?.(scUsage)
    }
    const rText = extractReasoning(provider, payload)
    if (rText) emitReasoning(rText)
    const dText = extractDelta(provider, payload, { streaming: true })
    if (dText) {
      if (splitter && (splitter.isActive() || !reasoningFull)) splitter.push(dText)
      else emit(dText)
    }
  }

  const processLine = line => {
    if (line === '') { flush(); return }
    if (line.startsWith(':')) {
      keepaliveCount += 1
      const elapsedMs = Date.now() - startedAt
      onKeepalive?.({ count: keepaliveCount, elapsedMs })
      if (!receivedPayload && keepaliveTimeoutMs > 0 && elapsedMs >= keepaliveTimeoutMs) {
        throw new Error('上游长时间仅返回保活心跳，未输出有效内容，请重试或降低推理强度。')
      }
      return
    }
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
  }

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    onActivity?.()
    let chunkText = decoder.decode(value, { stream: true })
    if (firstChunk) {
      firstChunk = false
      if (chunkText.charCodeAt(0) === 0xfeff) chunkText = chunkText.slice(1)
    }
    buffer += chunkText
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() ?? ''
    for (const line of lines) processLine(line)
  }
  buffer += decoder.decode()
  if (buffer) {
    for (const line of buffer.split(/\r?\n/)) processLine(line)
  }
  flush()
  splitter?.end()

  if (!full && !reasoningFull) {
    throw new Error('供应商返回空内容（可能触发拦截、配额不足或接口格式不兼容）')
  }
  return full
}

export function resolveModelRef(refOrQuery, providers = loadCatalog()) {
  const query = String(refOrQuery || '').trim()
  if (!query) throw new Error('model reference is required')
  if (query.includes('::')) return findModel(query, providers)
  const lower = query.toLowerCase()
  const matches = []
  for (const p of providers) {
    for (const m of p.models) {
      if (
        m.toLowerCase() === lower
        || `${p.name}/${m}`.toLowerCase() === lower
        || `${p.name} / ${m}`.toLowerCase() === lower
      ) {
        matches.push({ ...p, model: m, ref: `${p.id}::${m}` })
      }
    }
  }
  if (matches.length === 1) {
    const { ref: _ref, ...rest } = matches[0]
    return rest
  }
  if (!matches.length) throw new Error(`model not found: ${query}`)
  throw new Error(`ambiguous model "${query}", matches: ${matches.map(x => x.ref).join(', ')}`)
}

export function redactText(text, providers = loadCatalog()) {
  let out = String(text ?? '')
  for (const provider of providers) {
    const key = provider?.apiKey
    if (!key || key.length < 4) continue
    out = out.split(key).join('[REDACTED]')
    const encoded = encodeURIComponent(key)
    if (encoded !== key) out = out.split(encoded).join('[REDACTED]')
  }
  return out
}

export function nonStreamingEndpointFor(provider, options = {}) {
  const ep = endpointFor(provider, options)
  let url = ep.url
  if (provider.protocol === 'gemini') {
    url = url
      .replace(/:streamGenerateContent/i, ':generateContent')
      .replace(/([?&])alt=sse(&|$)/i, (_, p1, p2) => (p1 === '?' && p2 ? '?' : p2 ? p1 : ''))
      .replace(/[?&]$/, '')
  }
  return {
    url,
    headers: {
      ...ep.headers,
      accept: 'application/json',
    },
  }
}

export function splitLeadingThink(text) {
  const raw = String(text || '')
  const m = raw.match(/^\s*<think>\r?\n?([\s\S]*?)<\/think>\r?\n?([\s\S]*)$/)
  if (!m) return { reasoning: '', text: raw }
  return { reasoning: m[1], text: m[2] }
}

function safeParseArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  const str = String(raw || '').trim()
  if (!str) return {}
  try {
    const parsed = JSON.parse(str)
    return parsed && typeof parsed === 'object' ? parsed : { value: parsed }
  } catch {
    return { _raw: str }
  }
}

export async function completeTurn({
  ref,
  sessionId = '',
  messages,
  system = '',
  reasoning = '',
  tools = [],
  signal,
  providers = loadCatalog(),
}) {
  const provider = typeof ref === 'object' && ref?.protocol ? ref : resolveModelRef(ref, providers)
  const { url, headers } = nonStreamingEndpointFor(provider, { sessionId })
  const body = turnBodyFor(provider, messages, system, reasoning, tools, false, { sessionId })

  const { res, errText } = await fetchWithCacheFieldFallback(url, {
    headers,
    body,
    signal,
    provider,
  })
  if (!res.ok) {
    throw new Error(redactText(`HTTP ${res.status}: ${errText.slice(0, 500)}`, providers))
  }
  const data = await res.json()
  return parseTurnJson(provider, data, providers)
}

function turnBodyFor(provider, messages, system = '', reasoning = '', tools = [], stream = false, { sessionId = '' } = {}) {
  const effort = resolveEffortForModel(provider, reasoning)
  const budget = reasoningBudget(effort)
  const toolDefs = Array.isArray(tools) ? tools : []
  const cacheKey = resolvePromptCacheKey(provider, sessionId)

  if (provider.protocol === 'openai') {
    const list = Array.isArray(messages) ? messages : []
    const hasSys = list[0]?.role === 'system'
    return {
      model: provider.model,
      messages: [...(system && !hasSys ? [{ role: 'system', content: system }] : []), ...list],
      stream,
      ...(stream && shouldIncludeStreamOptions(provider) ? { stream_options: { include_usage: true } } : {}),
      ...(cacheKey ? { prompt_cache_key: cacheKey } : {}),
      ...(provider.maxTokens ? { max_tokens: provider.maxTokens } : {}),
      ...(effort ? { reasoning_effort: effort } : {}),
      ...(toolDefs.length ? {
        tools: toolDefs.map(t => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.parameters },
        })),
        tool_choice: 'auto',
      } : {}),
    }
  }
  if (provider.protocol === 'openai-responses') {
    return {
      model: provider.model,
      instructions: system || undefined,
      input: Array.isArray(messages) ? messages : [],
      stream,
      max_output_tokens: provider.maxTokens || 8192,
      ...(cacheKey ? { prompt_cache_key: cacheKey } : {}),
      ...(effort && effort !== 'off' ? { reasoning: { effort, summary: 'auto' } } : {}),
      ...(toolDefs.length ? {
        tools: toolDefs.map(t => ({
          type: 'function',
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      } : {}),
    }
  }
  if (provider.protocol === 'anthropic') {
    const baseMax = provider.maxTokens || 8192
    const useCacheControl = shouldIncludeAnthropicCacheControl(provider)
    const sysBlocks = useCacheControl ? anthropicSystemBlocks(system) : (typeof system === 'string' && system ? system : undefined)
    const anthTools = toolDefs.length
      ? toolDefs.map((t, idx) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
        ...(useCacheControl && idx === toolDefs.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
      }))
      : null
    const usedBreakpoints = (sysBlocks ? 1 : 0) + (anthTools ? 1 : 0)
    const anthMessages = useCacheControl ? applyAnthropicCacheBreakpoints(messages, usedBreakpoints) : messages
    return {
      model: provider.model,
      system: sysBlocks,
      messages: anthMessages,
      stream,
      max_tokens: budget ? Math.max(baseMax, budget + 4096) : baseMax,
      ...(budget ? { temperature: 1, thinking: { type: 'enabled', budget_tokens: budget } } : {}),
      ...(anthTools ? { tools: anthTools } : {}),
    }
  }
  const contents = (Array.isArray(messages) ? messages : []).map(m => {
    if (Array.isArray(m?.parts)) return { role: m.role === 'assistant' ? 'model' : (m.role || 'user'), parts: m.parts }
    return { role: m?.role === 'assistant' || m?.role === 'model' ? 'model' : 'user', parts: [{ text: String(m?.content || '') }] }
  })
  const thinkingConfig = effort === 'off'
    ? { thinkingBudget: 0 }
    : (budget ? { thinkingBudget: budget, includeThoughts: true } : null)
  return {
    contents,
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    generationConfig: {
      maxOutputTokens: provider.maxTokens || 8192,
      ...(thinkingConfig ? { thinkingConfig } : {}),
    },
    ...(toolDefs.length ? {
      tools: [{
        functionDeclarations: toolDefs.map(t => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      }],
    } : {}),
  }
}

export function buildTurnRequestBody(provider, messages, system = '', reasoning = '', tools = [], stream = false, options = {}) {
  return turnBodyFor(provider, messages, system, reasoning, tools, stream, options)
}

function parseTurnJson(provider, data, providers) {
  const items = Array.isArray(data) ? data : [data]
  for (const item of items) {
    const errMsg = extractError(provider, item)
    if (errMsg) throw new Error(redactText(errMsg, providers))
  }
  if (provider.protocol === 'openai') {
    const msg = data?.choices?.[0]?.message || {}
    const rawText = textFrom(msg.content)
    const explicitR = textFrom(msg.reasoning_content ?? msg.reasoning)
    let rText = explicitR
    let text = rawText
    if (!explicitR && rawText) {
      const split = splitLeadingThink(rawText)
      rText = split.reasoning
      text = split.text
    }
    const toolCalls = (Array.isArray(msg.tool_calls) ? msg.tool_calls : [])
      .map((tc, idx) => ({
        id: tc?.id || `call_${idx}`,
        name: tc?.function?.name || '',
        arguments: safeParseArgs(tc?.function?.arguments),
      }))
      .filter(tc => tc.name)
    return { protocol: 'openai', text, reasoning: rText, toolCalls, rawAssistant: msg, finishReason: String(data?.choices?.[0]?.finish_reason || ''), usage: extractCacheUsage(data) }
  }
  if (provider.protocol === 'openai-responses') {
    const output = Array.isArray(data?.output) ? data.output : []
    const finishReason = responseIncomplete(data) || String(data?.status || '')
    rejectTruncatedResponseCalls(finishReason, output)
    const rText = extractReasoning(provider, data)
    const text = extractDelta(provider, data, { streaming: false })
    const toolCalls = output
      .filter(item => item?.type === 'function_call' && item?.name)
      .map((item, idx) => ({
        id: item.call_id || item.id || `resp_fc_${idx}`,
        name: item.name,
        arguments: safeParseArgs(item.arguments),
      }))
    return { protocol: 'openai-responses', text, reasoning: rText, toolCalls, rawOutput: output, finishReason, usage: extractCacheUsage(data) }
  }
  if (provider.protocol === 'anthropic') {
    const content = Array.isArray(data?.content) ? data.content : []
    const rText = extractReasoning(provider, data)
    const text = extractDelta(provider, data, { streaming: false })
    const toolCalls = content
      .filter(b => b?.type === 'tool_use' && b?.name)
      .map((b, idx) => ({
        id: b.id || `anth_tu_${idx}`,
        name: b.name,
        arguments: safeParseArgs(b.input),
      }))
    return { protocol: 'anthropic', text, reasoning: rText, toolCalls, rawContent: content, finishReason: String(data?.stop_reason || ''), usage: extractCacheUsage(data) }
  }
  const parts = items.flatMap(item => Array.isArray(item?.candidates?.[0]?.content?.parts) ? item.candidates[0].content.parts : [])
  const rText = extractReasoning(provider, items)
  const text = parts.filter(p => p && p.thought !== true && !p.functionCall).map(p => p.text || '').join('')
  const toolCalls = parts
    .filter(p => p?.functionCall?.name)
    .map((p, idx) => ({
      id: `gem_fc_${idx}`,
      name: p.functionCall.name,
      arguments: safeParseArgs(p.functionCall.args),
    }))
  const gemReason = String(items.findLast(item => item?.candidates?.[0]?.finishReason)?.candidates[0].finishReason || '')
  let gemUsage = null
  for (const item of items) gemUsage = mergeUsage(gemUsage, extractCacheUsage(item))
  return { protocol: 'gemini', text, reasoning: rText, toolCalls, rawParts: parts, finishReason: gemReason, usage: gemUsage }
}

export async function streamTurnWithTools({
  ref,
  sessionId = '',
  messages,
  system = '',
  reasoning = '',
  tools = [],
  onDelta,
  onReasoning,
  onToolDelta,
  onActivity,
  onConnected,
  onKeepalive,
  onUsage,
  signal,
  idleTimeoutMs = 240_000,
  keepaliveTimeoutMs = 420_000,
  providers = loadCatalog(),
}) {
  const provider = typeof ref === 'object' && ref?.protocol ? ref : resolveModelRef(ref, providers)
  const { url, headers } = endpointFor(provider, { sessionId })
  const body = turnBodyFor(provider, messages, system, reasoning, tools, true, { sessionId })
  const startedAt = Date.now()

  const idleAc = new AbortController()
  const combinedSignal = signal ? AbortSignal.any([signal, idleAc.signal]) : idleAc.signal
  let idleTimer = null
  const bumpIdle = () => {
    if (idleTimer) clearTimeout(idleTimer)
    if (idleTimeoutMs > 0) {
      idleTimer = setTimeout(() => idleAc.abort(new Error(`供应商流式响应空闲超时（${Math.round(idleTimeoutMs / 1000)} 秒无新数据）`)), idleTimeoutMs)
    }
  }
  bumpIdle()

  try {
    const { res, errText } = await fetchWithCacheFieldFallback(url, {
      headers,
      body,
      signal: combinedSignal,
      provider,
    })
    if (!res.ok) {
      throw new Error(redactText(`HTTP ${res.status}: ${errText.slice(0, 500)}`, providers))
    }
    onConnected?.()
    const contentType = (res.headers.get('content-type') || '').toLowerCase()
    if (!contentType.includes('text/event-stream')) {
      const data = await res.json()
      const parsed = parseTurnJson(provider, data, providers)
      if (parsed.usage) onUsage?.(parsed.usage)
      if (parsed.reasoning) onReasoning?.(parsed.reasoning, parsed.reasoning)
      if (parsed.text) onDelta?.(parsed.text, parsed.text)
      return parsed
    }

    let full = ''
    let reasoningFull = ''
    let receivedPayload = false
    let keepaliveCount = 0
    const emit = text => { if (text) { receivedPayload = true; full += text; onDelta?.(text, full) } }
    const emitReasoning = text => { if (text) { receivedPayload = true; reasoningFull += text; onReasoning?.(text, reasoningFull) } }
    const splitter = provider.protocol === 'openai' ? createThinkSplitter(emitReasoning, emit) : null

    const oaiToolMap = new Map()
    const respItemsById = new Map()
    let respFinalOutput = null
    const anthBlocks = new Map()
    const gemParts = []
    let finishReason = ''
    let usage = null

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let dataLines = []
    let firstChunk = true

    const flush = () => {
      if (!dataLines.length) return
      const raw = dataLines.join('\n').trim()
      dataLines = []
      if (!raw || raw === '[DONE]') return
      let payload
      try { payload = JSON.parse(raw) } catch { return }
      const errMsg = extractError(provider, payload)
      if (errMsg) throw new Error(redactText(errMsg, providers))
      const u = extractCacheUsage(payload)
      if (u) {
        usage = mergeUsage(usage, u)
        onUsage?.(usage)
      }

      if (provider.protocol === 'openai') {
        const fr = payload?.choices?.[0]?.finish_reason
        if (fr) finishReason = String(fr)
        const rText = extractReasoning(provider, payload)
        if (rText) emitReasoning(rText)
        const dText = extractDelta(provider, payload, { streaming: true })
        if (dText) {
          if (splitter && (splitter.isActive() || !reasoningFull)) splitter.push(dText)
          else emit(dText)
        }
        const deltaCalls = payload?.choices?.[0]?.delta?.tool_calls
        const msgCalls = payload?.choices?.[0]?.message?.tool_calls
        for (const tc of [...(Array.isArray(deltaCalls) ? deltaCalls : []), ...(Array.isArray(msgCalls) ? msgCalls : [])]) {
          const idx = tc?.index ?? oaiToolMap.size
          const cur = oaiToolMap.get(idx) || { id: '', name: '', args: '' }
          if (tc?.id) cur.id = tc.id
          if (tc?.function?.name) cur.name += tc.function.name
          if (typeof tc?.function?.arguments === 'string') cur.args += tc.function.arguments
          else if (tc?.function?.arguments && typeof tc.function.arguments === 'object') cur.args = JSON.stringify(tc.function.arguments)
          oaiToolMap.set(idx, cur)
          if (cur.name) { receivedPayload = true; onToolDelta?.({ index: idx, id: cur.id, name: cur.name, argsChars: cur.args.length }) }
        }
        return
      }

      if (provider.protocol === 'openai-responses') {
        const fr = responseIncomplete(payload) || payload?.response?.status
        if (fr && ['response.completed', 'response.incomplete'].includes(payload?.type)) finishReason = String(fr)
        const rText = extractReasoning(provider, payload)
        if (rText) emitReasoning(rText)
        const dText = extractDelta(provider, payload, { streaming: true })
        if (dText) emit(dText)
        if (payload?.type === 'response.output_item.added' && payload?.item?.id) {
          const item = { ...payload.item, arguments: payload.item.arguments || '' }
          respItemsById.set(payload.item.id, item)
          if (item.type === 'function_call' && item.name) {
            receivedPayload = true
            onToolDelta?.({ index: respItemsById.size - 1, id: item.call_id || item.id, name: item.name, argsChars: String(item.arguments || '').length })
          }
        } else if (payload?.type === 'response.function_call_arguments.delta' && payload?.item_id) {
          const cur = respItemsById.get(payload.item_id) || { type: 'function_call', id: payload.item_id, call_id: payload.item_id, name: '', arguments: '' }
          cur.arguments = `${cur.arguments || ''}${payload.delta || ''}`
          respItemsById.set(payload.item_id, cur)
          if (cur.name) { receivedPayload = true; onToolDelta?.({ index: 0, id: cur.call_id || cur.id, name: cur.name, argsChars: cur.arguments.length }) }
        } else if (payload?.type === 'response.output_item.done' && payload?.item?.id) {
          respItemsById.set(payload.item.id, payload.item)
        } else if (['response.completed', 'response.incomplete'].includes(payload?.type) && Array.isArray(payload?.response?.output)) {
          respFinalOutput = payload.response.output
        }
        return
      }

      if (provider.protocol === 'anthropic') {
        const sr = payload?.delta?.stop_reason || payload?.message?.stop_reason
        if (sr) finishReason = String(sr)
        if (payload?.type === 'content_block_start' && payload?.content_block) {
          const idx = payload.index ?? anthBlocks.size
          const block = { ...payload.content_block, _json: '' }
          anthBlocks.set(idx, block)
          if (block.type === 'tool_use' && block.name) {
            receivedPayload = true
            onToolDelta?.({ index: idx, id: block.id || '', name: block.name, argsChars: 0 })
          }
        } else if (payload?.type === 'content_block_delta') {
          const idx = payload.index ?? 0
          const block = anthBlocks.get(idx)
          if (payload?.delta?.type === 'thinking_delta') {
            const t = textFrom(payload.delta.thinking)
            emitReasoning(t)
            if (block) block.thinking = `${block.thinking || ''}${t}`
          } else if (payload?.delta?.type === 'signature_delta' && block) {
            block.signature = `${block.signature || ''}${payload.delta.signature || ''}`
          } else if (payload?.delta?.type === 'text_delta') {
            const t = payload.delta.text || ''
            emit(t)
            if (block) block.text = `${block.text || ''}${t}`
          } else if (payload?.delta?.type === 'input_json_delta' && block) {
            block._json = `${block._json || ''}${payload.delta.partial_json || ''}`
            if (block.type === 'tool_use' && block.name) {
              receivedPayload = true
              onToolDelta?.({ index: idx, id: block.id || '', name: block.name, argsChars: block._json.length })
            }
          }
        } else if (payload?.type === 'content_block_stop') {
          const block = anthBlocks.get(payload.index)
          if (block && block.type === 'tool_use' && block._json) {
            block.input = safeParseArgs(block._json)
          }
        }
        return
      }

      const gemFr = payload?.candidates?.[0]?.finishReason
      if (gemFr) finishReason = String(gemFr)
      const parts = payload?.candidates?.[0]?.content?.parts
      if (Array.isArray(parts)) {
        for (const p of parts) {
          if (!p) continue
          gemParts.push(p)
          if (p.thought === true) emitReasoning(p.text || '')
          else if (p.text) emit(p.text)
        }
      }
    }

    const processLine = line => {
      if (line === '') { flush(); return }
      if (line.startsWith(':')) {
        keepaliveCount += 1
        const elapsedMs = Date.now() - startedAt
        onKeepalive?.({ count: keepaliveCount, elapsedMs })
        if (!receivedPayload && keepaliveTimeoutMs > 0 && elapsedMs >= keepaliveTimeoutMs) {
          throw new Error('上游长时间仅返回保活心跳，未输出有效内容，请重试或降低推理强度。')
        }
        return
      }
      if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
    }

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bumpIdle()
      onActivity?.()
      let chunkText = decoder.decode(value, { stream: true })
      if (firstChunk) {
        firstChunk = false
        if (chunkText.charCodeAt(0) === 0xfeff) chunkText = chunkText.slice(1)
      }
      buffer += chunkText
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) processLine(line)
    }
    buffer += decoder.decode()
    if (buffer) {
      for (const line of buffer.split(/\r?\n/)) processLine(line)
    }
    flush()
    splitter?.end()

    if (provider.protocol === 'openai') {
      const toolCalls = [...oaiToolMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, tc], idx) => ({
          id: tc.id || `call_${idx}`,
          name: tc.name,
          arguments: safeParseArgs(tc.args),
          _rawArgs: tc.args,
        }))
        .filter(tc => tc.name)
      const rawAssistant = {
        role: 'assistant',
        content: full || null,
        ...(toolCalls.length ? {
          tool_calls: toolCalls.map(tc => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc._rawArgs || JSON.stringify(tc.arguments) },
          })),
        } : {}),
      }
      return {
        protocol: 'openai',
        text: full,
        reasoning: reasoningFull,
        toolCalls: toolCalls.map(({ _rawArgs, ...rest }) => rest),
        rawAssistant,
        finishReason,
        usage,
      }
    }

    if (provider.protocol === 'openai-responses') {
      const streamedOutput = [...respItemsById.values()]
      const rawOutput = respFinalOutput || streamedOutput
      rejectTruncatedResponseCalls(finishReason, rawOutput, streamedOutput)
      const toolCalls = rawOutput
        .filter(item => item?.type === 'function_call' && item?.name)
        .map((item, idx) => ({
          id: item.call_id || item.id || `resp_fc_${idx}`,
          name: item.name,
          arguments: safeParseArgs(item.arguments),
        }))
      return { protocol: 'openai-responses', text: full, reasoning: reasoningFull, toolCalls, rawOutput, finishReason, usage }
    }

    if (provider.protocol === 'anthropic') {
      const rawContent = [...anthBlocks.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, b]) => {
          const { _json, ...clean } = b
          if (clean.type === 'tool_use' && _json && !clean.input) clean.input = safeParseArgs(_json)
          return clean
        })
      const toolCalls = rawContent
        .filter(b => b?.type === 'tool_use' && b?.name)
        .map((b, idx) => ({
          id: b.id || `anth_tu_${idx}`,
          name: b.name,
          arguments: safeParseArgs(b.input),
        }))
      return { protocol: 'anthropic', text: full, reasoning: reasoningFull, toolCalls, rawContent, finishReason, usage }
    }

    const toolCalls = gemParts
      .filter(p => p?.functionCall?.name)
      .map((p, idx) => ({
        id: `gem_fc_${idx}`,
        name: p.functionCall.name,
        arguments: safeParseArgs(p.functionCall.args),
      }))
    return { protocol: 'gemini', text: full, reasoning: reasoningFull, toolCalls, rawParts: gemParts, finishReason, usage }
  } finally {
    if (idleTimer) clearTimeout(idleTimer)
  }
}

export async function probeModel(refOrQuery, { providers = loadCatalog(), timeoutMs = 15_000, healthStore = defaultHealthStore() } = {}) {
  const provider = resolveModelRef(refOrQuery, providers)
  const resolvedRef = `${provider.id}::${provider.model}`
  const startedAt = Date.now()
  try {
    await completeTurn({
      ref: { ...provider, maxTokens: 16 },
      messages: [{ role: 'user', content: 'Reply with OK' }],
      system: 'Reply briefly with OK.',
      signal: AbortSignal.timeout(timeoutMs),
      providers,
    })
    const latencyMs = Date.now() - startedAt
    recordSuccess(resolvedRef, latencyMs, healthStore)
    return { ref: resolvedRef, ok: true, latencyMs }
  } catch (error) {
    const latencyMs = Date.now() - startedAt
    const err = redactText(error?.message || error, providers)
    recordFailure(resolvedRef, err, healthStore)
    return { ref: resolvedRef, ok: false, latencyMs, error: err }
  }
}
