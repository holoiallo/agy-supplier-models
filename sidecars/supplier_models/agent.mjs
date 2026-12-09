import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { createToolExecutor } from './agent_tools.mjs'
import { defaultHealthStore, recordFailure, recordSuccess } from './health.mjs'
import { loadCatalog, redactText, resolveModelRef, streamTurnWithTools } from './provider.mjs'

const MAX_SESSIONS = 30
const sessions = new Map()

export function defaultSessionsDir() {
  return process.env.AGY_SUPPLIER_SESSIONS_DIR
    || path.join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-supplier-models', 'sessions')
}

export function clearMemorySessionsForTest() {
  sessions.clear()
}

function sessionFilePath(sessionsDir, sessionId) {
  const clean = String(sessionId || '').trim()
  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(clean)) return null
  return path.join(sessionsDir, `${clean}.json`)
}

function mergedFilesModified(session) {
  return [...new Set([...(session.persistedFilesModified || []), ...session.executor.getModifiedFiles()])]
}

function mergedFileDiffs(session) {
  const map = new Map()
  for (const d of session.persistedFileDiffs || []) map.set(d.path, d)
  for (const d of session.executor.getFileDiffs()) map.set(d.path, d)
  return [...map.values()].slice(0, 10)
}

function persistSession(session, sessionsDir = defaultSessionsDir()) {
  const file = sessionFilePath(sessionsDir, session.id)
  if (!file) return
  try {
    mkdirSync(sessionsDir, { recursive: true })
    const data = {
      id: session.id,
      ref: session.ref,
      protocol: session.protocol,
      cwd: session.cwd,
      mode: session.mode,
      allowCommands: session.allowCommands,
      allowWeb: session.allowWeb,
      reasoning: session.reasoning,
      system: session.system,
      protocolMessages: session.protocolMessages,
      toolTrace: session.toolTrace,
      filesModified: mergedFilesModified(session),
      fileDiffs: mergedFileDiffs(session),
      status: session.status,
      lastAnswer: session.lastAnswer,
      lastError: session.lastError,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    }
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`
    const payload = JSON.stringify(data, null, 2)
    try {
      writeFileSync(tmp, payload, 'utf8')
      renameSync(tmp, file)
    } catch {
      try { unlinkSync(tmp) } catch {}
      writeFileSync(file, payload, 'utf8')
    }
    const entries = readdirSync(sessionsDir)
      .filter(f => f.endsWith('.json'))
      .map(f => {
        const full = path.join(sessionsDir, f)
        try { return { full, mtime: statSync(full).mtimeMs } } catch { return { full, mtime: 0 } }
      })
      .sort((a, b) => b.mtime - a.mtime)
    for (const stale of entries.slice(MAX_SESSIONS)) {
      try { unlinkSync(stale.full) } catch {}
    }
  } catch {}
}

function loadRawPersistedSession(sessionId, sessionsDir = defaultSessionsDir()) {
  const file = sessionFilePath(sessionsDir, sessionId)
  if (!file || !existsSync(file)) return null
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    return raw && typeof raw === 'object' ? raw : null
  } catch {
    return null
  }
}

function hydrateSession(sessionId, { sessionsDir = defaultSessionsDir(), providers = loadCatalog(), auditLog } = {}) {
  const id = String(sessionId || '').trim()
  if (sessions.has(id)) return sessions.get(id)
  const raw = loadRawPersistedSession(id, sessionsDir)
  if (!raw) return null
  const provider = resolveModelRef(raw.ref, providers)
  const executor = createToolExecutor({
    cwd: raw.cwd || '',
    mode: raw.mode,
    allowCommands: raw.allowCommands,
    allowWeb: raw.allowWeb !== false,
    redact: s => redactText(s, providers),
    auditLog,
  })
  const session = {
    id: raw.id || id,
    ref: raw.ref,
    protocol: provider.protocol,
    provider,
    cwd: executor.cwd,
    mode: executor.mode,
    allowCommands: executor.allowCommands,
    allowWeb: executor.allowWeb,
    reasoning: String(raw.reasoning || ''),
    system: String(raw.system || ''),
    executor,
    protocolMessages: Array.isArray(raw.protocolMessages) ? raw.protocolMessages : [],
    toolTrace: Array.isArray(raw.toolTrace) ? raw.toolTrace : [],
    persistedFilesModified: Array.isArray(raw.filesModified) ? raw.filesModified : [],
    persistedFileDiffs: Array.isArray(raw.fileDiffs) ? raw.fileDiffs : [],
    status: raw.status || 'completed',
    lastAnswer: String(raw.lastAnswer || ''),
    lastError: String(raw.lastError || ''),
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
  }
  storeSession(session)
  return session
}

function buildDefaultSystem({ cwd, hasWorkspace, mode, allowCommands, allowWeb }) {
  const lines = []
  if (hasWorkspace) {
    lines.push(`You are a specialized third-party subagent collaborating with Antigravity inside workspace: ${cwd}.`)
    if (mode === 'workspace_write') {
      lines.push(allowCommands
        ? 'You may read, find/search, write/edit/delete workspace files, and run commands inside the workspace.'
        : 'You may read, find/search, and write/edit/delete workspace files, but command execution is disabled.')
    } else {
      lines.push('You are in READ-ONLY workspace mode: only inspect files/directories; do not claim to have modified files.')
    }
  } else {
    lines.push('You are a specialized third-party subagent collaborating with Antigravity (no local workspace attached).')
  }
  if (allowWeb) {
    lines.push('You have internet access via `web_search` and `web_fetch` tools—use them proactively when asked for online information, docs, or URLs.')
  }
  lines.push('Use the provided tools directly instead of guessing. Never fabricate file paths, webpage contents, or command output.')
  lines.push('When finished, respond concisely with concrete findings, changes made, and verification evidence.')
  return lines.join('\n')
}

export function appendUserMessageToProtocol(protocol, protocolMessages, text) {
  if (protocol === 'gemini') {
    protocolMessages.push({ role: 'user', parts: [{ text }] })
  } else {
    protocolMessages.push({ role: 'user', content: text })
  }
}

function appendAssistantFinal(session, res) {
  const text = res.text || ''
  if (session.protocol === 'gemini') {
    session.protocolMessages.push({ role: 'model', parts: res.rawParts?.length ? res.rawParts : [{ text }] })
  } else if (session.protocol === 'anthropic') {
    session.protocolMessages.push({ role: 'assistant', content: res.rawContent?.length ? res.rawContent : text })
  } else if (session.protocol === 'openai-responses') {
    if (res.rawOutput?.length) session.protocolMessages.push(...res.rawOutput)
    else session.protocolMessages.push({ role: 'assistant', content: text })
  } else {
    session.protocolMessages.push({ role: 'assistant', content: text })
  }
}

export function appendToolRoundToProtocol(protocol, protocolMessages, res, toolResults) {
  if (protocol === 'openai') {
    const toolCallsPayload = res.rawAssistant?.tool_calls?.length
      ? res.rawAssistant.tool_calls
      : res.toolCalls.map(tc => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: JSON.stringify(tc.arguments || {}) },
      }))
    protocolMessages.push({
      role: 'assistant',
      content: res.rawAssistant?.content ?? (res.text || null),
      tool_calls: toolCallsPayload,
    })
    for (const tr of toolResults) {
      protocolMessages.push({ role: 'tool', tool_call_id: tr.id, content: tr.output })
    }
    return
  }
  if (protocol === 'openai-responses') {
    if (res.rawOutput?.length) {
      protocolMessages.push(...res.rawOutput)
    } else {
      for (const tc of res.toolCalls) {
        protocolMessages.push({
          type: 'function_call',
          call_id: tc.id,
          name: tc.name,
          arguments: JSON.stringify(tc.arguments || {}),
        })
      }
    }
    for (const tr of toolResults) {
      protocolMessages.push({ type: 'function_call_output', call_id: tr.id, output: tr.output })
    }
    return
  }
  if (protocol === 'anthropic') {
    const blocks = res.rawContent?.length
      ? res.rawContent
      : res.toolCalls.map(tc => ({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments || {} }))
    protocolMessages.push({ role: 'assistant', content: blocks })
    protocolMessages.push({
      role: 'user',
      content: toolResults.map(tr => ({
        type: 'tool_result',
        tool_use_id: tr.id,
        content: tr.output,
        ...(tr.ok ? {} : { is_error: true }),
      })),
    })
    return
  }
  const modelParts = res.rawParts?.length
    ? res.rawParts
    : res.toolCalls.map(tc => ({ functionCall: { name: tc.name, args: tc.arguments || {} } }))
  protocolMessages.push({ role: 'model', parts: modelParts })
  protocolMessages.push({
    role: 'user',
    parts: toolResults.map(tr => ({
      functionResponse: {
        name: tr.name,
        response: { ok: tr.ok, output: tr.output },
      },
    })),
  })
}

async function executeLoop(session, {
  maxTurns = 30,
  timeoutMs = 300_000,
  providers,
  onProgress,
  includeReasoning = false,
  healthStore = defaultHealthStore(),
  sessionsDir = defaultSessionsDir(),
} = {}) {
  const startedAt = Date.now()
  const turnLimit = Math.max(1, Math.min(100, Math.floor(Number(maxTurns) || 30)))
  const deadlineMs = Math.max(5000, Math.min(1_200_000, Math.floor(Number(timeoutMs) || 300_000)))
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`子 Agent 运行超时（${Math.round(deadlineMs / 1000)} 秒）`)), deadlineMs)
  const reasoningParts = []
  let turnsUsed = 0
  let lastText = ''

  session.status = 'running'
  session.updatedAt = Date.now()
  persistSession(session, sessionsDir)

  try {
    for (let turn = 1; turn <= turnLimit; turn++) {
      turnsUsed = turn
      onProgress?.({ progress: turn, total: turnLimit, message: `第 ${turn}/${turnLimit} 轮：请求 ${session.ref}` })
      const turnStart = Date.now()
      const res = await streamTurnWithTools({
        ref: session.provider,
        messages: session.protocolMessages,
        system: session.system,
        reasoning: session.reasoning,
        tools: session.executor.definitions,
        signal: controller.signal,
        idleTimeoutMs: Math.min(120_000, deadlineMs),
        providers,
      })
      recordSuccess(session.ref, Date.now() - turnStart, healthStore)
      if (res.reasoning) reasoningParts.push(res.reasoning)
      if (res.text) lastText = res.text

      if (!res.toolCalls.length) {
        appendAssistantFinal(session, res)
        session.status = 'completed'
        session.lastAnswer = res.text
        session.updatedAt = Date.now()
        persistSession(session, sessionsDir)
        const fullReasoning = reasoningParts.join('\n\n')
        return {
          sessionId: session.id,
          ref: session.ref,
          status: 'completed',
          answer: res.text,
          ...(includeReasoning ? { reasoning: fullReasoning } : {}),
          reasoningChars: fullReasoning.length,
          turns: turnsUsed,
          filesModified: mergedFilesModified(session),
          fileDiffs: mergedFileDiffs(session),
          toolTrace: session.toolTrace,
          ms: Date.now() - startedAt,
        }
      }

      const toolResults = []
      for (const tc of res.toolCalls) {
        const t0 = Date.now()
        const result = await session.executor.execute(tc.name, tc.arguments)
        const entry = {
          turn,
          tool: tc.name,
          args: tc.arguments,
          ok: result.ok,
          ms: Date.now() - t0,
          summary: result.summary,
        }
        session.toolTrace.push(entry)
        toolResults.push({ id: tc.id, name: tc.name, ok: result.ok, output: result.output })
        onProgress?.({ progress: turn, total: turnLimit, message: `第 ${turn}/${turnLimit} 轮：完成 ${tc.name} (${result.summary})` })
      }
      appendToolRoundToProtocol(session.protocol, session.protocolMessages, res, toolResults)
      session.updatedAt = Date.now()
      persistSession(session, sessionsDir)
    }

    session.status = 'max_turns'
    session.lastAnswer = lastText
    session.updatedAt = Date.now()
    persistSession(session, sessionsDir)
    const fullReasoning = reasoningParts.join('\n\n')
    return {
      sessionId: session.id,
      ref: session.ref,
      status: 'max_turns',
      answer: lastText || `已达到最大工具轮次上限 (${turnLimit})，请基于 toolTrace 继续追问或缩小任务范围。`,
      ...(includeReasoning ? { reasoning: fullReasoning } : {}),
      reasoningChars: fullReasoning.length,
      turns: turnsUsed,
      filesModified: mergedFilesModified(session),
      fileDiffs: mergedFileDiffs(session),
      toolTrace: session.toolTrace,
      ms: Date.now() - startedAt,
    }
  } catch (error) {
    session.status = 'error'
    session.lastError = redactText(error?.message || error, providers)
    session.updatedAt = Date.now()
    recordFailure(session.ref, session.lastError, healthStore)
    persistSession(session, sessionsDir)
    throw new Error(session.lastError)
  } finally {
    clearTimeout(timer)
  }
}

function storeSession(session) {
  sessions.set(session.id, session)
  while (sessions.size > MAX_SESSIONS) {
    const oldestKey = sessions.keys().next().value
    if (oldestKey) sessions.delete(oldestKey)
  }
}

export async function runSupplierAgent({
  ref,
  task,
  cwd = '',
  mode = 'read_only',
  allowCommands = false,
  allowWeb = true,
  reasoning = '',
  system = '',
  maxTurns = 20,
  timeoutMs = 300_000,
  includeReasoning = false,
  sessionId,
  providers = loadCatalog(),
  onProgress,
  healthStore = defaultHealthStore(),
  sessionsDir = defaultSessionsDir(),
  auditLog,
}) {
  const prompt = String(task || '').trim()
  if (!prompt) throw new Error('task 不能为空')
  const provider = resolveModelRef(ref, providers)
  const resolvedRef = `${provider.id}::${provider.model}`
  const executor = createToolExecutor({
    cwd,
    mode,
    allowCommands,
    allowWeb,
    redact: s => redactText(s, providers),
    auditLog,
  })
  const id = String(sessionId || '').trim() || `sa_${randomUUID().slice(0, 8)}`
  const session = {
    id,
    ref: resolvedRef,
    protocol: provider.protocol,
    provider,
    cwd: executor.cwd,
    mode: executor.mode,
    allowCommands: executor.allowCommands,
    allowWeb: executor.allowWeb,
    reasoning: String(reasoning || ''),
    system: String(system || '').trim() || buildDefaultSystem(executor),
    executor,
    protocolMessages: [],
    toolTrace: [],
    persistedFilesModified: [],
    persistedFileDiffs: [],
    status: 'created',
    lastAnswer: '',
    lastError: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  storeSession(session)
  appendUserMessageToProtocol(session.protocol, session.protocolMessages, prompt)
  return executeLoop(session, { maxTurns, timeoutMs, providers, onProgress, includeReasoning, healthStore, sessionsDir })
}

export async function continueSupplierAgent({
  sessionId,
  prompt,
  maxTurns = 20,
  timeoutMs = 300_000,
  includeReasoning = false,
  providers = loadCatalog(),
  onProgress,
  healthStore = defaultHealthStore(),
  sessionsDir = defaultSessionsDir(),
  auditLog,
}) {
  const session = hydrateSession(sessionId, { sessionsDir, providers, auditLog })
  if (!session) throw new Error(`subagent session not found: ${sessionId}`)
  const text = String(prompt || '').trim()
  if (!text) throw new Error('prompt 不能为空')
  appendUserMessageToProtocol(session.protocol, session.protocolMessages, text)
  return executeLoop(session, { maxTurns, timeoutMs, providers, onProgress, includeReasoning, healthStore, sessionsDir })
}

export function getAgentSession(sessionId, { sessionsDir = defaultSessionsDir() } = {}) {
  const id = String(sessionId || '').trim()
  const mem = sessions.get(id)
  if (mem) {
    return {
      sessionId: mem.id,
      ref: mem.ref,
      protocol: mem.protocol,
      cwd: mem.cwd,
      mode: mem.mode,
      allowCommands: mem.allowCommands,
      allowWeb: mem.allowWeb,
      status: mem.status,
      turnsCompleted: mem.toolTrace.length,
      filesModified: mergedFilesModified(mem),
      fileDiffs: mergedFileDiffs(mem),
      toolTrace: mem.toolTrace,
      lastAnswer: mem.lastAnswer,
      lastError: mem.lastError,
      createdAt: mem.createdAt,
      updatedAt: mem.updatedAt,
    }
  }
  const raw = loadRawPersistedSession(id, sessionsDir)
  if (!raw) return null
  return {
    sessionId: raw.id,
    ref: raw.ref,
    protocol: raw.protocol,
    cwd: raw.cwd,
    mode: raw.mode,
    allowCommands: Boolean(raw.allowCommands),
    allowWeb: raw.allowWeb !== false,
    status: raw.status,
    turnsCompleted: Array.isArray(raw.toolTrace) ? raw.toolTrace.length : 0,
    filesModified: Array.isArray(raw.filesModified) ? raw.filesModified : [],
    fileDiffs: Array.isArray(raw.fileDiffs) ? raw.fileDiffs : [],
    toolTrace: Array.isArray(raw.toolTrace) ? raw.toolTrace : [],
    lastAnswer: String(raw.lastAnswer || ''),
    lastError: String(raw.lastError || ''),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  }
}

export function listAgentSessions({ limit = 20, sessionsDir = defaultSessionsDir() } = {}) {
  const map = new Map()
  if (existsSync(sessionsDir)) {
    for (const f of readdirSync(sessionsDir)) {
      if (!f.endsWith('.json')) continue
      try {
        const raw = JSON.parse(readFileSync(path.join(sessionsDir, f), 'utf8'))
        if (raw?.id) {
          map.set(raw.id, {
            sessionId: raw.id,
            ref: raw.ref,
            cwd: raw.cwd,
            mode: raw.mode,
            status: raw.status,
            toolCalls: Array.isArray(raw.toolTrace) ? raw.toolTrace.length : 0,
            filesModified: Array.isArray(raw.filesModified) ? raw.filesModified : [],
            updatedAt: Number(raw.updatedAt) || 0,
          })
        }
      } catch {}
    }
  }
  for (const s of sessions.values()) {
    map.set(s.id, {
      sessionId: s.id,
      ref: s.ref,
      cwd: s.cwd,
      mode: s.mode,
      status: s.status,
      toolCalls: s.toolTrace.length,
      filesModified: mergedFilesModified(s),
      updatedAt: s.updatedAt,
    })
  }
  return [...map.values()]
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, Math.max(1, limit))
}
