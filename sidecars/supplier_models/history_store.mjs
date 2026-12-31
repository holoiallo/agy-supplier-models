import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const MAX_PERSISTED_CONVS = 200
const MAX_TURNS_PER_CONV = 80
export const MAX_PERSISTED_TOOLS_PER_TURN = 200
export const MAX_PROTOCOL_HISTORY_BYTES = 2_000_000
const CONV_ID_RE = /^[a-zA-Z0-9_-]{1,120}$/

export function defaultHistoryDir() {
  return process.env.AGY_SUPPLIER_HISTORY_DIR
    || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-supplier-models', 'history')
}

export function defaultUiStatePath() {
  return process.env.AGY_SUPPLIER_UI_STATE
    || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-supplier-models', 'ui-state.json')
}

function safeConvFile(historyDir, convId) {
  const clean = String(convId || '').trim()
  if (!CONV_ID_RE.test(clean)) return ''
  return join(historyDir, `${clean}.json`)
}

function atomicWriteText(filePath, payload, { mode, dirMode } = {}) {
  const dir = dirname(filePath)
  mkdirSync(dir, dirMode !== undefined ? { recursive: true, mode: dirMode } : { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`
  const writeOpts = mode !== undefined ? { encoding: 'utf8', mode } : 'utf8'
  try {
    writeFileSync(tmp, payload, writeOpts)
    renameSync(tmp, filePath)
  } catch {
    try { unlinkSync(tmp) } catch {}
    writeFileSync(filePath, payload, writeOpts)
  }
}

function atomicWriteJson(filePath, data, opts) {
  atomicWriteText(filePath, JSON.stringify(data), opts)
}

export function compactTurns(turns) {
  if (!Array.isArray(turns)) return []
  return turns.slice(-MAX_TURNS_PER_CONV).filter(t => t && typeof t === 'object').map(turn => {
    const out = {
      id: String(turn.id || ''),
      prompt: String(turn.prompt || ''),
      label: String(turn.label || ''),
      ref: String(turn.ref || ''),
      effort: String(turn.effort || ''),
      trace: String(turn.trace || ''),
      answer: String(turn.answer || ''),
      at: Number(turn.at || 0),
    }
    if (typeof turn.nativeCountAtSend === 'number') out.nativeCountAtSend = turn.nativeCountAtSend
    if (turn.pending) out.pending = true
    if (turn.stopped) out.stopped = true
    if (turn.error) out.error = String(turn.error)
    if (typeof turn.durationMs === 'number') out.durationMs = turn.durationMs
    if (typeof turn.thinkMs === 'number') out.thinkMs = turn.thinkMs
    const rawTools = Array.isArray(turn.tools) ? turn.tools : []
    const declaredToolCount = Number.isFinite(Number(turn.toolCount)) ? Math.floor(Number(turn.toolCount)) : 0
    if (rawTools.length) {
      const totalToolCount = Math.max(rawTools.length, declaredToolCount)
      out.tools = rawTools.length > MAX_PERSISTED_TOOLS_PER_TURN ? rawTools.slice(-MAX_PERSISTED_TOOLS_PER_TURN) : rawTools
      if (totalToolCount > out.tools.length) out.toolCount = totalToolCount
    } else if (declaredToolCount > 0) {
      out.toolCount = declaredToolCount
    }
    if (Array.isArray(turn.images) && turn.images.length) out.imageCount = turn.images.length
    else if (typeof turn.imageCount === 'number' && turn.imageCount > 0) out.imageCount = turn.imageCount
    return out
  }).filter(t => t.id)
}

export function loadConversationHistory(convId, historyDir = defaultHistoryDir()) {
  const file = safeConvFile(historyDir, convId)
  if (!file || !existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return compactTurns(parsed)
  } catch {
    return []
  }
}

export function saveConversationHistory(convId, turns, historyDir = defaultHistoryDir()) {
  const file = safeConvFile(historyDir, convId)
  if (!file) return []
  const compact = compactTurns(turns)
  if (!compact.length) {
    try { if (existsSync(file)) unlinkSync(file) } catch {}
    clearProtocolHistory(convId, historyDir)
    return []
  }
  try {
    atomicWriteJson(file, compact)
    const files = readdirSync(historyDir)
      .filter(f => f.endsWith('.json'))
      .map(f => {
        const full = join(historyDir, f)
        try { return { name: f, full, mtime: statSync(full).mtimeMs } } catch { return { name: f, full, mtime: 0 } }
      })
      .sort((a, b) => b.mtime - a.mtime)
    for (const stale of files.slice(MAX_PERSISTED_CONVS)) {
      try { unlinkSync(stale.full) } catch {}
      clearProtocolHistory(stale.name.slice(0, -5), historyDir)
    }
  } catch {}
  return compact
}

export function loadUiState(uiStatePath = defaultUiStatePath()) {
  const empty = { lastSelection: '', selections: {}, reasoning: {} }
  try {
    if (!existsSync(uiStatePath)) return empty
    const parsed = JSON.parse(readFileSync(uiStatePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return empty
    return {
      lastSelection: typeof parsed.lastSelection === 'string' ? parsed.lastSelection : '',
      selections: parsed.selections && typeof parsed.selections === 'object' && !Array.isArray(parsed.selections) ? { ...parsed.selections } : {},
      reasoning: parsed.reasoning && typeof parsed.reasoning === 'object' && !Array.isArray(parsed.reasoning) ? { ...parsed.reasoning } : {},
    }
  } catch {
    return empty
  }
}

export function saveUiState(patch = {}, uiStatePath = defaultUiStatePath()) {
  const cur = loadUiState(uiStatePath)
  if (typeof patch.lastSelection === 'string') cur.lastSelection = patch.lastSelection.trim()
  if (typeof patch.conversationId === 'string') {
    const convId = patch.conversationId.trim()
    if (CONV_ID_RE.test(convId) && typeof patch.selectedRef === 'string') {
      const ref = patch.selectedRef.trim()
      delete cur.selections[convId]
      cur.selections[convId] = ref // An empty ref is an explicit native choice.
      const keys = Object.keys(cur.selections)
      if (keys.length > MAX_PERSISTED_CONVS) {
        for (const oldKey of keys.slice(0, keys.length - MAX_PERSISTED_CONVS)) delete cur.selections[oldKey]
      }
    }
  }
  if (typeof patch.reasoningRef === 'string' && patch.reasoningRef.trim() && typeof patch.reasoning === 'string') {
    const ref = patch.reasoningRef.trim()
    const val = patch.reasoning.trim()
    if (val) cur.reasoning[ref] = val
    else delete cur.reasoning[ref]
  }
  try { atomicWriteJson(uiStatePath, cur) } catch {}
  return cur
}

function safeProtocolFile(historyDir, convId) {
  const clean = String(convId || '').trim()
  if (!CONV_ID_RE.test(clean)) return ''
  return join(historyDir, 'protocol', `${clean}.json`)
}

export function loadProtocolHistory(convId, historyDir = defaultHistoryDir()) {
  const file = safeProtocolFile(historyDir, convId)
  if (!file || !existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.messages)) return null
    const providerId = String(parsed.providerId || '').trim()
    const model = String(parsed.model || '').trim()
    const protocol = String(parsed.protocol || '').trim()
    if (!providerId || !model || !protocol) return null
    const prefixEntries = Array.isArray(parsed.prefixEntries)
      ? parsed.prefixEntries
        .filter(e => e && typeof e === 'object' && (e.role === 'user' || e.role === 'assistant') && typeof e.textHash === 'string')
        .map(e => ({
          role: e.role,
          textHash: e.textHash,
          ...(Array.isArray(e.imageHashes) && e.imageHashes.length ? { imageHashes: e.imageHashes.map(String) } : {}),
        }))
      : []
    return {
      providerId,
      model,
      protocol,
      baseUrl: String(parsed.baseUrl || '').trim(),
      cwd: typeof parsed.cwd === 'string' ? parsed.cwd : '',
      toolsMode: String(parsed.toolsMode || '').trim(),
      allowExternalPaths: typeof parsed.allowExternalPaths === 'boolean' ? parsed.allowExternalPaths : null,
      messages: parsed.messages,
      prefixEntries,
      lastAnswerHash: String(parsed.lastAnswerHash || ''),
      lastToolSummaryHash: String(parsed.lastToolSummaryHash || ''),
      updatedAt: Number(parsed.updatedAt || 0),
    }
  } catch {
    return null
  }
}

export function saveProtocolHistory(convId, entry = {}, historyDir = defaultHistoryDir()) {
  const file = safeProtocolFile(historyDir, convId)
  if (!file) return null
  const providerId = String(entry.providerId || '').trim()
  const model = String(entry.model || '').trim()
  const protocol = String(entry.protocol || '').trim()
  const messages = Array.isArray(entry.messages) ? entry.messages : []
  if (!providerId || !model || !protocol || !messages.length) return null
  const record = {
    providerId,
    model,
    protocol,
    ...(entry.baseUrl ? { baseUrl: String(entry.baseUrl).trim() } : {}),
    ...(typeof entry.cwd === 'string' ? { cwd: entry.cwd } : {}),
    ...(entry.toolsMode ? { toolsMode: String(entry.toolsMode).trim() } : {}),
    ...(typeof entry.allowExternalPaths === 'boolean' ? { allowExternalPaths: entry.allowExternalPaths } : {}),
    messages,
    ...(Array.isArray(entry.prefixEntries) ? { prefixEntries: entry.prefixEntries } : {}),
    ...(entry.lastAnswerHash ? { lastAnswerHash: String(entry.lastAnswerHash) } : {}),
    ...(entry.lastToolSummaryHash ? { lastToolSummaryHash: String(entry.lastToolSummaryHash) } : {}),
    updatedAt: Number(entry.updatedAt || Date.now()),
  }
  try {
    const serialized = JSON.stringify(record)
    if (Buffer.byteLength(serialized, 'utf8') > MAX_PROTOCOL_HISTORY_BYTES) {
      clearProtocolHistory(convId, historyDir)
      return null
    }
    atomicWriteText(file, serialized, { mode: 0o600, dirMode: 0o700 })
    const dir = dirname(file)
    const files = readdirSync(dir)
      .filter(f => f.endsWith('.json'))
      .map(f => {
        const full = join(dir, f)
        try { return { full, mtime: statSync(full).mtimeMs } } catch { return { full, mtime: 0 } }
      })
      .sort((a, b) => b.mtime - a.mtime)
    for (const stale of files.slice(MAX_PERSISTED_CONVS)) {
      try { unlinkSync(stale.full) } catch {}
    }
    return record
  } catch {
    return null
  }
}

export function clearProtocolHistory(convId, historyDir = defaultHistoryDir()) {
  const file = safeProtocolFile(historyDir, convId)
  if (!file || !existsSync(file)) return false
  try { unlinkSync(file); return true } catch { return false }
}
