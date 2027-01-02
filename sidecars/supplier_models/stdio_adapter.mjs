import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

export const STDIO_ADAPTER_PROTOCOL = 'stdio-adapter'
export const ADAPTER_MANIFEST_NAME = 'supplier-adapter.json'

const MAX_SESSION_ENTRIES = 160
const SAFE_CONV_ID_RE = /^[a-zA-Z0-9_-]{1,120}$/
const SAFE_ADAPTER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const SAFE_MODEL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,140}$/
const RESUME_RETRY_ERR_RE = /invalid[- ]session|session.*not found|thread.*not found|no rollout found|unknown thread|cannot resume|account-unavailable|account-disabled/i

function expandHome(rawPath, home = homedir()) {
  const s = String(rawPath || '').trim()
  if (!s) return ''
  if (s === '~') return home
  if (s.startsWith('~/') || s.startsWith('~\\')) return join(home, s.slice(2))
  return s
}

function readJsonSafe(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function atomicWriteJson(filePath, data) {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`
  const payload = JSON.stringify(data, null, 2)
  try {
    writeFileSync(tmp, payload, 'utf8')
    renameSync(tmp, filePath)
  } catch {
    try { unlinkSync(tmp) } catch {}
    writeFileSync(filePath, payload, 'utf8')
  }
}

export function defaultAdapterSessionStore(home = homedir(), env = process.env) {
  return String(
    env?.AGY_SUPPLIER_ADAPTER_SESSIONS
    || join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-supplier-models', 'adapter-sessions.json'),
  ).trim()
}

export function defaultAdapterPluginDirs(home = homedir(), env = process.env) {
  const raw = String(env?.AGY_SUPPLIER_ADAPTER_DIRS || '').trim()
  if (raw) {
    const sep = process.platform === 'win32' ? ';' : ':'
    return raw.split(sep).map(s => expandHome(s, home)).filter(Boolean)
  }
  return [join(home, '.gemini', 'config', 'plugins')]
}

export function shortVariantLabel(label, id = '') {
  const raw = String(label || '').trim()
  const stripped = raw.replace(/\s*[（(][^()（）]*[)）]\s*$/u, '').trim()
  return stripped || raw || String(id || '').trim() || 'Default'
}

export function formatResolvedAdapterTurnLabel({
  providerShortTitle = '',
  variantId = '',
  variantLabel = '',
  baseModel = '',
  requestedVariant = '',
  autoId = 'auto',
} = {}) {
  const prefix = String(providerShortTitle || '').trim()
  const shortVar = variantLabel || variantId ? shortVariantLabel(variantLabel, variantId) : ''
  const modelPart = String(baseModel || '').trim()
  const head = [prefix, shortVar].filter(Boolean).join(' ')
  const base = head && modelPart ? `${head} · ${modelPart}` : (modelPart || head)
  if (!base) return ''
  return requestedVariant && requestedVariant === autoId ? `${base} (Auto)` : base
}

function cleanModelSlugs(rawList) {
  if (!Array.isArray(rawList)) return []
  const out = []
  const seen = new Set()
  for (const item of rawList) {
    const slug = String(item || '').trim()
    if (!slug || !SAFE_MODEL_SLUG_RE.test(slug) || seen.has(slug)) continue
    seen.add(slug)
    out.push(slug)
  }
  return out
}

function safeResolveEntry(manifestDir, entryRel) {
  const raw = String(entryRel || '').trim()
  if (!raw) return ''
  const baseDir = resolve(manifestDir)
  const resolved = resolve(baseDir, raw)
  const rel = relative(baseDir, resolved)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return ''
  return existsSync(resolved) ? resolved : ''
}

function loadAdapterFromManifestFile(manifestPath, { localConfig = null, home = homedir() } = {}) {
  const raw = readJsonSafe(manifestPath)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (Number(raw.schemaVersion || 1) !== 1) return null

  const id = String(raw.id || '').trim().toLowerCase()
  if (!SAFE_ADAPTER_ID_RE.test(id)) return null

  const localOverride = localConfig?.adapters?.[id] && typeof localConfig.adapters[id] === 'object'
    ? localConfig.adapters[id]
    : null
  if (localOverride?.enabled === false) return null

  const manifestDir = dirname(manifestPath)
  const entryScript = safeResolveEntry(manifestDir, raw.entry)
  if (!entryScript) return null

  const runtime = String(raw.runtime || 'node').trim().toLowerCase()
  if (runtime !== 'node') return null

  const name = (typeof localOverride?.name === 'string' && localOverride.name.trim())
    ? localOverride.name.trim()
    : (String(raw.name || id).trim() || id)
  const shortTitle = String(localOverride?.shortTitle || raw.shortTitle || name).trim().slice(0, 32)
  const icon = ['openai', 'spark'].includes(String(raw.icon || '').trim().toLowerCase())
    ? String(raw.icon).trim().toLowerCase()
    : 'spark'
  const excludeFromAutoMix = raw.excludeFromAutoMix !== false
  const sessionMode = String(raw.sessionMode || 'resume').trim().toLowerCase() === 'stateless' ? 'stateless' : 'resume'

  const configPath = raw.configPath ? expandHome(raw.configPath, home) : ''
  const externalCfg = configPath ? readJsonSafe(configPath) : null

  const overrideModels = cleanModelSlugs(localOverride?.models)
  const cfgModels = cleanModelSlugs(externalCfg?.chatModels || externalCfg?.models)
  const defaultModels = cleanModelSlugs(raw.defaultModels || raw.models)
  const baseModels = overrideModels.length ? overrideModels : (cfgModels.length ? cfgModels : defaultModels)
  if (!baseModels.length) return null

  const rawVs = raw.variantSelector && typeof raw.variantSelector === 'object' && raw.variantSelector.enabled === true
    ? raw.variantSelector
    : null

  const models = []
  const modelMeta = {}
  let variantSelectorUi = null

  if (rawVs) {
    const autoId = String(rawVs.autoId || 'auto').trim().toLowerCase()
    const autoLabel = String(rawVs.autoLabel || 'Auto').trim()
    const autoDisplayName = String(rawVs.autoDisplayName || `${autoLabel}`).trim()
    const autoTooltip = String(rawVs.autoTooltip || '').trim()
    const quotaGlobalKey = typeof rawVs.quotaGlobalKey === 'string' && /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(rawVs.quotaGlobalKey.trim())
      ? rawVs.quotaGlobalKey.trim()
      : ''

    const rawVariants = Array.isArray(externalCfg?.accounts) && externalCfg.accounts.length
      ? externalCfg.accounts
      : (Array.isArray(rawVs.variants) ? rawVs.variants : [])
    const variants = rawVariants
      .filter(v => v && typeof v === 'object' && v.enabled !== false && typeof v.id === 'string' && v.id.trim())
      .map((v, idx) => ({
        id: v.id.trim().toLowerCase(),
        label: typeof v.label === 'string' && v.label.trim() ? v.label.trim() : v.id.trim(),
        priority: Number.isFinite(Number(v.priority)) ? Math.floor(Number(v.priority)) : idx + 1,
      }))
      .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))

    if (!variants.length && !autoId) return null

    for (const slug of baseModels) {
      if (autoId) {
        const autoKey = `${autoId}/${slug}`
        models.push(autoKey)
        modelMeta[autoKey] = {
          displayName: `${autoDisplayName} · ${slug}`,
          triggerLabel: `${shortTitle} ${autoLabel} · ${slug}`,
          variantId: autoId,
          variantLabel: autoLabel,
          baseModel: slug,
        }
      }
      for (const v of variants) {
        const key = `${v.id}/${slug}`
        models.push(key)
        modelMeta[key] = {
          displayName: `${v.label} · ${slug}`,
          triggerLabel: `${shortTitle} ${shortVariantLabel(v.label, v.id)} · ${slug}`,
          variantId: v.id,
          variantLabel: v.label,
          baseModel: slug,
        }
      }
    }

    variantSelectorUi = {
      enabled: true,
      autoId,
      autoLabel,
      autoTooltip,
      ...(quotaGlobalKey ? { quotaGlobalKey } : {}),
    }
  } else {
    for (const slug of baseModels) {
      models.push(slug)
      modelMeta[slug] = {
        displayName: slug,
        triggerLabel: `${shortTitle} · ${slug}`,
        baseModel: slug,
      }
    }
  }

  return {
    id,
    name,
    protocol: STDIO_ADAPTER_PROTOCOL,
    baseUrl: `stdio-adapter://${id}`,
    apiKey: '',
    models,
    modelMeta,
    ...(raw.reasoningEfforts !== undefined ? { reasoningEfforts: raw.reasoningEfforts } : {}),
    excludeFromAutoMix,
    adapter: {
      entryScript,
      manifestPath,
      runtime,
      sessionMode,
      shortTitle,
      autoId: variantSelectorUi?.autoId || '',
    },
    ui: {
      shortTitle,
      icon,
      ...(variantSelectorUi ? { variantSelector: variantSelectorUi } : {}),
    },
  }
}

export function discoverStdioAdapters({
  localConfig = null,
  home = homedir(),
  env = process.env,
  pluginDirs = null,
  explicitManifests = null,
} = {}) {
  if (localConfig?.excludeStdioAdapters === true) return []

  const manifestPaths = []
  const seenPaths = new Set()
  const addManifest = rawPath => {
    const abs = resolve(expandHome(rawPath, home))
    const key = process.platform === 'win32' ? abs.toLowerCase() : abs
    if (!abs || seenPaths.has(key) || !existsSync(abs)) return
    seenPaths.add(key)
    manifestPaths.push(abs)
  }

  const dirs = Array.isArray(pluginDirs) ? pluginDirs : defaultAdapterPluginDirs(home, env)
  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const candidate = join(dir, entry.name, ADAPTER_MANIFEST_NAME)
      if (existsSync(candidate)) addManifest(candidate)
    }
  }

  const envManifests = String(env?.AGY_SUPPLIER_ADAPTER_MANIFESTS || '').trim()
  if (envManifests) {
    const sep = process.platform === 'win32' ? ';' : ':'
    for (const m of envManifests.split(sep)) if (m.trim()) addManifest(m)
  }
  if (Array.isArray(explicitManifests)) {
    for (const m of explicitManifests) if (typeof m === 'string' && m.trim()) addManifest(m)
  }
  if (Array.isArray(localConfig?.stdioAdapters)) {
    for (const m of localConfig.stdioAdapters) {
      if (typeof m === 'string' && m.trim()) addManifest(m)
      else if (m && typeof m === 'object' && typeof m.manifest === 'string') addManifest(m.manifest)
    }
  }

  const out = []
  const seenIds = new Set()
  for (const mp of manifestPaths) {
    const provider = loadAdapterFromManifestFile(mp, { localConfig, home })
    if (!provider || seenIds.has(provider.id)) continue
    seenIds.add(provider.id)
    out.push(provider)
  }
  return out
}

export function parseAdapterModelSpec(modelSpec, autoId = 'auto') {
  const clean = String(modelSpec || '').trim()
  const slash = clean.indexOf('/')
  if (slash > 0) {
    return {
      requestedVariant: clean.slice(0, slash).trim().toLowerCase(),
      baseModel: clean.slice(slash + 1).trim(),
    }
  }
  return { requestedVariant: autoId || '', baseModel: clean }
}

export function loadAdapterSessionStore(storePath = defaultAdapterSessionStore()) {
  const data = readJsonSafe(storePath)
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
}

function sessionKeyFor(adapterId, convId) {
  return `${String(adapterId || 'adapter').trim()}::${String(convId || '').trim()}`
}

export function saveAdapterSessionEntry(adapterId, convId, entry, storePath = defaultAdapterSessionStore()) {
  const cleanConv = String(convId || '').trim()
  if (!SAFE_CONV_ID_RE.test(cleanConv)) return
  const key = sessionKeyFor(adapterId, cleanConv)
  const store = loadAdapterSessionStore(storePath)
  if (!entry) {
    if (Object.hasOwn(store, key)) {
      delete store[key]
      try { atomicWriteJson(storePath, store) } catch {}
    }
    return
  }
  store[key] = { ...entry, updatedAt: Date.now() }
  const entries = Object.entries(store)
    .sort((a, b) => (Number(b[1]?.updatedAt) || 0) - (Number(a[1]?.updatedAt) || 0))
    .slice(0, MAX_SESSION_ENTRIES)
  try { atomicWriteJson(storePath, Object.fromEntries(entries)) } catch {}
}

function messageTextOf(msg) {
  const text = String(msg?.content || '').trim()
  if (text) return text
  if (Array.isArray(msg?.images) && msg.images.length) return '[Image attached]'
  return ''
}

function textFingerprint(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 80)
}

export function formatMessagesAsPrompt(messages, { heading = '[Conversation History]' } = {}) {
  const list = (Array.isArray(messages) ? messages : [])
    .map(m => ({ role: m?.role === 'assistant' ? 'assistant' : 'user', text: messageTextOf(m) }))
    .filter(m => m.text)
  if (!list.length) return ''
  if (list.length === 1 && list[0].role === 'user') return list[0].text
  const last = list[list.length - 1]
  const earlier = list.slice(0, -1)
  const historyLines = earlier.map(m => `${m.role === 'assistant' ? 'Assistant' : 'User'}:\n${m.text}`).join('\n\n')
  if (last.role !== 'user') {
    return `${heading}\n${historyLines}\n\nAssistant:\n${last.text}`
  }
  return `${heading}\n${historyLines}\n\n[Current User Request]\n${last.text}`
}

export function planAdapterTurn({
  adapterId = 'adapter',
  sessionMode = 'resume',
  autoId = 'auto',
  convId = '',
  requestedVariant = '',
  toolsMode = 'web_readonly',
  cwd = '',
  messages = [],
  sessionStorePath = defaultAdapterSessionStore(),
} = {}) {
  const cleanConvId = String(convId || '').trim()
  const fullPrompt = formatMessagesAsPrompt(messages)
  const latestUser = [...(Array.isArray(messages) ? messages : [])].reverse().find(m => m?.role === 'user')
  const latestImages = Array.isArray(latestUser?.images) ? latestUser.images : []

  if (sessionMode === 'stateless' || !SAFE_CONV_ID_RE.test(cleanConvId) || !Array.isArray(messages) || messages.length < 2) {
    return {
      mode: 'fresh',
      sessionId: '',
      prompt: fullPrompt,
      fullPrompt,
      images: latestImages,
    }
  }

  const store = loadAdapterSessionStore(sessionStorePath)
  const prev = store[sessionKeyFor(adapterId, cleanConvId)]
  const knownCount = Number(prev?.knownMessageCount || 0)
  const sameVariant = !requestedVariant
    || (autoId && requestedVariant === autoId)
    || requestedVariant === prev?.variantId
  const sameEnv = prev?.toolsMode === toolsMode && (toolsMode === 'off' || String(prev?.cwd || '') === String(cwd || ''))
  const hasNewTurns = Boolean(prev?.sessionId) && knownCount >= 2 && messages.length > knownCount

  let fingerprintOk = false
  if (hasNewTurns) {
    const prevAssistant = messages[knownCount - 1]
    const prevUser = messages[knownCount - 2]
    const aMatch = !prev.lastAssistantPrefix
      || (prevAssistant?.role === 'assistant' && textFingerprint(messageTextOf(prevAssistant)).startsWith(prev.lastAssistantPrefix.slice(0, 40)))
    const uMatch = !prev.lastUserPrefix
      || (prevUser?.role === 'user' && textFingerprint(messageTextOf(prevUser)).startsWith(prev.lastUserPrefix.slice(0, 40)))
    fingerprintOk = aMatch && uMatch
  }

  if (!prev?.sessionId || !sameVariant || !sameEnv || !hasNewTurns || !fingerprintOk) {
    return {
      mode: 'fresh',
      sessionId: '',
      prompt: fullPrompt,
      fullPrompt,
      images: latestImages,
    }
  }

  const deltaMsgs = messages.slice(knownCount)
  const resumePrompt = deltaMsgs.length === 1 && deltaMsgs[0]?.role === 'user'
    ? messageTextOf(deltaMsgs[0])
    : formatMessagesAsPrompt(deltaMsgs, { heading: '[Messages from other models in this conversation since our last turn]' })

  return {
    mode: 'resume',
    sessionId: prev.sessionId,
    pinnedVariantId: prev.variantId || '',
    prompt: resumePrompt || fullPrompt,
    fullPrompt,
    images: latestImages,
  }
}

function fmtElapsed(ms) {
  const sec = Math.max(1, Math.round(Number(ms || 0) / 1000))
  return sec >= 60 ? `${Math.floor(sec / 60)}m ${sec % 60}s` : `${sec}s`
}

function summarizeToolEnd(ev) {
  if (ev.name === 'apply_patch') {
    const parts = []
    if (ev.path) parts.push(ev.path)
    if (Number.isFinite(Number(ev.added)) || Number.isFinite(Number(ev.removed))) {
      parts.push(`+${Number(ev.added) || 0} -${Number(ev.removed) || 0}`)
    }
    return parts.join(' ') || (ev.ok === false ? 'failed' : 'ok')
  }
  const out = String(ev.output || '').replace(/\s+/g, ' ').trim()
  if (out) return out.slice(0, 80)
  return ev.ok === false ? 'failed' : 'ok'
}

export function buildChildNodeEnv(baseEnv = process.env) {
  const env = { ...baseEnv }
  // Antigravity managed sidecars may run via Electron's executable with ELECTRON_RUN_AS_NODE=1.
  if (!/(?:^|[\\/])node(?:\.exe)?$/i.test(process.execPath)) {
    env.ELECTRON_RUN_AS_NODE = '1'
  }
  env.NODE_USE_ENV_PROXY = '0'
  return env
}

function runAdapterOnce({
  entryScript,
  shortTitle,
  payload,
  signal,
  onConnected,
  onHeartbeat,
  onReasoning,
  onDelta,
  onToolEvent,
}) {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    let child = null
    let killTimer = null
    let stdoutBuf = ''
    let stderrText = ''
    let blockDeltaCount = 0
    let answerText = ''
    let reasoningText = ''
    let donePayload = null
    let errorPayload = null
    let activeVariantLabel = ''
    const titlePrefix = shortTitle || 'Adapter'

    const finish = (err, val) => {
      if (settled) return
      settled = true
      if (killTimer) { clearTimeout(killTimer); killTimer = null }
      signal?.removeEventListener('abort', onAbort)
      if (err) rejectPromise(err)
      else resolvePromise(val)
    }

    const requestAbort = () => {
      if (!child || child.exitCode !== null) return
      try {
        if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
          child.stdin.write(JSON.stringify({ type: 'abort' }) + '\n')
        }
      } catch {}
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (child && child.exitCode === null) {
            try { child.kill('SIGTERM') } catch {}
          }
        }, 2000)
        killTimer.unref?.()
      }
    }

    const onAbort = () => {
      requestAbort()
      const reason = signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason || '用户停止生成'))
      finish(Object.assign(reason, { name: 'AbortError', code: 'ABORT_ERR' }))
    }

    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    try {
      child = spawn(process.execPath, [entryScript, 'run'], {
        env: buildChildNodeEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      })
    } catch (err) {
      finish(new Error(`启动本地适配器进程失败：${err?.message || err}`))
      return
    }

    const toolArgsById = new Map()
    const handleEvent = ev => {
      if (!ev || typeof ev !== 'object') return
      const type = String(ev.type || '')
      if (type === 'init') {
        const varLabel = ev.accountLabel || ev.variantLabel || ev.accountId || ev.variantId || ''
        activeVariantLabel = varLabel ? shortVariantLabel(varLabel, ev.accountId || ev.variantId) : ''
        onConnected?.({ accountId: ev.accountId || ev.variantId || '', accountLabel: varLabel })
        if (activeVariantLabel) {
          onHeartbeat?.(`已路由至 ${titlePrefix} [${activeVariantLabel}]，等待响应…`)
        }
        return
      }
      if (type === 'phase') {
        const who = activeVariantLabel ? `${titlePrefix} [${activeVariantLabel}]` : titlePrefix
        if (ev.phase === 'tool') onHeartbeat?.(`${who} 正在执行工具…`)
        else if (ev.phase === 'thinking') onHeartbeat?.(`${who} 正在思考…`)
        return
      }
      if (type === 'heartbeat') {
        const who = shortVariantLabel(ev.accountLabel || ev.variantLabel || '', ev.accountId || ev.variantId || '') || activeVariantLabel
        const prefix = who ? `${titlePrefix} [${who}]` : titlePrefix
        const label = ev.phase === 'tool' ? '正在执行工具' : '正在思考'
        onHeartbeat?.(`${prefix} ${label}… (${fmtElapsed(ev.elapsedMs)})`)
        return
      }
      if (type === 'thinking') {
        const rawText = String(ev.text || '')
        if (!rawText) return
        if (ev.streaming === true) {
          reasoningText += rawText
          onReasoning?.(rawText)
        } else {
          const trimmed = rawText.trim()
          if (!trimmed) return
          const piece = reasoningText ? `\n${trimmed}` : trimmed
          reasoningText += piece
          onReasoning?.(piece)
        }
        return
      }
      if (type === 'tool_start') {
        const id = String(ev.id || `adapter_tool_${Date.now()}`)
        const name = String(ev.name || 'tool')
        const args = {
          ...(ev.path ? { path: ev.path } : {}),
          ...(ev.command ? { command: ev.command } : {}),
          ...(ev.query ? { query: ev.query } : {}),
        }
        toolArgsById.set(id, args)
        onToolEvent?.({ id, name, args, status: 'running' })
        return
      }
      if (type === 'tool_end') {
        const id = String(ev.id || `adapter_tool_${Date.now()}`)
        const name = String(ev.name || 'tool')
        const prevArgs = toolArgsById.get(id) || {}
        toolArgsById.delete(id)
        const args = {
          ...prevArgs,
          ...(ev.path ? { path: ev.path } : {}),
          ...(ev.command ? { command: ev.command } : {}),
          ...(ev.query ? { query: ev.query } : {}),
        }
        onToolEvent?.({
          id,
          name,
          args,
          status: ev.ok === false ? 'error' : 'ok',
          summary: summarizeToolEnd(ev),
        })
        return
      }
      if (type === 'delta') {
        const text = String(ev.text || '')
        if (!text) return
        if (ev.streaming === true) {
          answerText += text
          onDelta?.(text)
        } else {
          const piece = blockDeltaCount > 0 ? `\n\n${text}` : text
          blockDeltaCount += 1
          answerText += piece
          onDelta?.(piece)
        }
        return
      }
      if (type === 'done') {
        donePayload = ev
        return
      }
      if (type === 'error') {
        errorPayload = ev
      }
    }

    child.stdin?.on('error', () => {})
    try {
      child.stdin?.write(JSON.stringify({ action: 'run', ...payload }) + '\n')
    } catch (err) {
      finish(new Error(`向本地适配器写入请求失败：${err?.message || err}`))
      return
    }

    child.stdout?.setEncoding('utf8').on('data', chunk => {
      stdoutBuf += chunk
      const lines = stdoutBuf.split(/\r?\n/)
      stdoutBuf = lines.pop() ?? ''
      for (const raw of lines) {
        const line = raw.trim()
        if (!line) continue
        try { handleEvent(JSON.parse(line)) } catch {}
      }
    })

    child.stderr?.setEncoding('utf8').on('data', chunk => {
      if (stderrText.length < 4096) stderrText += chunk.slice(0, 4096 - stderrText.length)
    })

    child.once('error', err => {
      finish(new Error(`本地适配器进程异常：${err?.message || err}`))
    })

    child.once('close', code => {
      if (stdoutBuf.trim()) {
        try { handleEvent(JSON.parse(stdoutBuf.trim())) } catch {}
      }
      if (errorPayload) {
        const err = new Error(String(errorPayload.message || '本地适配器调用失败'))
        err.code = String(errorPayload.code || 'stdio-adapter-error')
        err.hadSideEffects = Boolean(errorPayload.hadSideEffects)
        finish(err)
        return
      }
      if (donePayload) {
        const finalText = answerText || String(donePayload.text || '')
        if (!answerText && finalText) {
          answerText = finalText
          onDelta?.(finalText)
        }
        finish(null, {
          text: finalText,
          reasoning: reasoningText,
          variantId: String(donePayload.accountId || donePayload.variantId || ''),
          variantLabel: String(donePayload.accountLabel || donePayload.variantLabel || ''),
          model: String(donePayload.model || ''),
          requestedVariant: String(donePayload.requestedAccount || donePayload.requestedVariant || ''),
          routingMode: String(donePayload.routingMode || ''),
          transport: String(donePayload.transport || ''),
          sessionId: String(donePayload.sessionId || ''),
          usage: donePayload.usage || null,
        })
        return
      }
      const errMsg = stderrText.trim() || `本地适配器异常退出（code ${code ?? 1}）`
      finish(new Error(errMsg.slice(0, 600)))
    })
  })
}

export async function streamStdioAdapterChat({
  provider,
  model,
  messages,
  system = '',
  reasoning = '',
  toolsMode = 'web_readonly',
  cwd = '',
  convId = '',
  signal,
  onConnected,
  onHeartbeat,
  onReasoning,
  onDelta,
  onToolEvent,
  sessionStorePath = defaultAdapterSessionStore(),
} = {}) {
  const entryScript = String(provider?.adapter?.entryScript || '').trim()
  if (!entryScript || !existsSync(entryScript)) {
    throw new Error(`未找到本地适配器脚本：${provider?.name || provider?.id || 'stdio-adapter'}`)
  }

  const adapterId = String(provider?.id || 'adapter')
  const shortTitle = String(provider?.adapter?.shortTitle || provider?.name || adapterId)
  const sessionMode = String(provider?.adapter?.sessionMode || 'resume')
  const autoId = String(provider?.adapter?.autoId || '')
  const { requestedVariant, baseModel } = parseAdapterModelSpec(model, autoId)

  const plan = planAdapterTurn({
    adapterId,
    sessionMode,
    autoId,
    convId,
    requestedVariant,
    toolsMode,
    cwd,
    messages,
    sessionStorePath,
  })

  const buildPayload = ({ prompt, sessionId }) => ({
    model: String(model || baseModel),
    reasoningEffort: String(reasoning || '').trim(),
    prompt,
    systemPrompt: String(system || '').slice(0, 4000),
    cwd: String(cwd || ''),
    toolsMode: String(toolsMode || 'web_readonly'),
    images: plan.images,
    ...(sessionId ? { sessionId } : {}),
  })

  let result
  try {
    result = await runAdapterOnce({
      entryScript,
      shortTitle,
      payload: buildPayload({ prompt: plan.prompt, sessionId: plan.sessionId }),
      signal,
      onConnected,
      onHeartbeat,
      onReasoning,
      onDelta,
      onToolEvent,
    })
  } catch (err) {
    const canRetryFresh = plan.mode === 'resume'
      && !signal?.aborted
      && !err?.hadSideEffects
      && (RESUME_RETRY_ERR_RE.test(String(err?.message || '')) || RESUME_RETRY_ERR_RE.test(String(err?.code || '')))
    if (!canRetryFresh) throw err
    saveAdapterSessionEntry(adapterId, convId, null, sessionStorePath)
    onHeartbeat?.('原会话线程不可续接，已携带上下文自动重建新线程…')
    result = await runAdapterOnce({
      entryScript,
      shortTitle,
      payload: buildPayload({ prompt: plan.fullPrompt, sessionId: '' }),
      signal,
      onConnected,
      onHeartbeat,
      onReasoning,
      onDelta,
      onToolEvent,
    })
  }

  if (sessionMode !== 'stateless' && result.sessionId && SAFE_CONV_ID_RE.test(String(convId || '').trim())) {
    const lastUser = [...(Array.isArray(messages) ? messages : [])].reverse().find(m => m?.role === 'user')
    saveAdapterSessionEntry(adapterId, convId, {
      sessionId: result.sessionId,
      variantId: result.variantId,
      variantLabel: result.variantLabel,
      requestedVariant,
      baseModel: result.model || baseModel,
      toolsMode,
      cwd: toolsMode === 'off' ? '' : String(cwd || ''),
      knownMessageCount: (Array.isArray(messages) ? messages.length : 0) + 1,
      lastUserPrefix: textFingerprint(messageTextOf(lastUser)),
      lastAssistantPrefix: textFingerprint(result.text),
    }, sessionStorePath)
  }

  const resolvedLabel = (result.variantId || result.variantLabel)
    ? formatResolvedAdapterTurnLabel({
      providerShortTitle: shortTitle,
      variantId: result.variantId,
      variantLabel: result.variantLabel,
      baseModel: result.model || baseModel,
      requestedVariant,
      autoId,
    })
    : ''
  return { ...result, resolvedLabel }
}

export function probeStdioAdapterModel({
  provider,
  model,
  timeoutMs = 15_000,
} = {}) {
  const entryScript = String(provider?.adapter?.entryScript || '').trim()
  if (!entryScript || !existsSync(entryScript)) {
    return Promise.resolve({ ok: false, latencyMs: 0, error: '未找到本地适配器脚本。' })
  }
  const startedAt = Date.now()
  return new Promise(resolvePromise => {
    let settled = false
    let stdout = ''
    let stderr = ''
    let child
    try {
      child = spawn(process.execPath, [entryScript, 'probe'], {
        env: buildChildNodeEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      })
    } catch (err) {
      resolvePromise({ ok: false, latencyMs: Date.now() - startedAt, error: err?.message || String(err) })
      return
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill('SIGTERM') } catch {}
      resolvePromise({ ok: false, latencyMs: Date.now() - startedAt, error: '本地适配器状态探测超时' })
    }, Math.max(3000, Number(timeoutMs) || 15_000))
    timer.unref?.()

    const done = res => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(res)
    }

    child.stdin?.on('error', () => {})
    try {
      child.stdin?.end(JSON.stringify({ action: 'probe', model: String(model || '') }) + '\n')
    } catch {}

    child.stdout?.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    child.stderr?.setEncoding('utf8').on('data', chunk => {
      if (stderr.length < 2048) stderr += chunk.slice(0, 2048 - stderr.length)
    })
    child.once('error', err => done({ ok: false, latencyMs: Date.now() - startedAt, error: err?.message || String(err) }))
    child.once('close', () => {
      const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) || ''
      try {
        const parsed = JSON.parse(line)
        done({
          ok: Boolean(parsed.ok),
          latencyMs: Number.isFinite(Number(parsed.latencyMs)) ? Number(parsed.latencyMs) : (Date.now() - startedAt),
          ...(parsed.summary ? { summary: String(parsed.summary) } : {}),
          ...(parsed.error ? { error: String(parsed.error) } : {}),
        })
      } catch {
        done({
          ok: false,
          latencyMs: Date.now() - startedAt,
          error: (stderr.trim() || '本地适配器状态探测返回异常').slice(0, 300),
        })
      }
    })
  })
}
