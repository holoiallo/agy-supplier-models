import { readFileSync } from 'node:fs'
import { continueSupplierAgent, getAgentSession, listAgentSessions, runSupplierAgent } from './agent.mjs'
import { defaultHealthStore, isCoolingDown, loadHealthStore, pickFallbackModel, recordFailure, recordSuccess } from './health.mjs'
import { loadMixConfig } from './mix_settings.mjs'
import { completeTurn, loadCatalog, publicCatalog, redactText, resolveModelRef } from './provider.mjs'

const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
const DEFAULT_CALL_TIMEOUT_MS = 60_000

const TOOLS = [
  {
    name: 'supplier_list_models',
    description: '列出当前已配置的第三方供应商与模型列表（含健康度/延迟/冷却状态与混合开关状态，不含密钥）。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'supplier_ask',
    description: '向指定第三方供应商模型发起单轮直答（无本地工具），支持单请求超时、冷却自动降级与精简返回。',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: '模型标识（如 "prov_id::glm-5.3" 或无歧义模型名 "glm-5.3"）。' },
        prompt: { type: 'string', description: '发送给第三方模型的提示词或问题。' },
        system: { type: 'string', description: '可选系统提示词。' },
        reasoning: { type: 'string', enum: ['', 'low', 'medium', 'high', 'xhigh'], description: '可选推理强度。' },
        includeReasoning: { type: 'boolean', description: '是否返回完整思考流正文（默认 false，仅返回 reasoningChars 以节省主上下文）。' },
        timeoutMs: { type: 'integer', description: '单请求超时毫秒数（5000-300000，默认 60000）。' },
        autoFallback: { type: 'boolean', description: '遇冷却或 429/503/超时 时是否自动降级到同族或健康备选模型（默认 true）。' },
      },
      required: ['ref', 'prompt'],
    },
  },
  {
    name: 'supplier_parallel',
    description: '并发向多个第三方模型发送同一问题并汇总结果，支持单模型超时、quorum 达标早停、冷却自动降级与精简输出。',
    inputSchema: {
      type: 'object',
      properties: {
        refs: { type: 'array', items: { type: 'string' }, description: '要并发询问的模型标识列表（1-8 个）。' },
        prompt: { type: 'string', description: '发送给所有模型的统一提示词。' },
        system: { type: 'string', description: '可选系统提示词。' },
        reasoning: { type: 'string', enum: ['', 'low', 'medium', 'high', 'xhigh'], description: '可选推理强度。' },
        includeReasoning: { type: 'boolean', description: '是否返回每个模型的完整思考流（默认 false）。' },
        timeoutMs: { type: 'integer', description: '单模型超时毫秒数（5000-300000，默认 60000）。' },
        quorum: { type: 'integer', description: '可选达标早停数量（如 3 个里成功 2 个即返回，取消慢尾请求）。' },
        autoFallback: { type: 'boolean', description: '冷却/故障时是否自动替换或降级到健康备选模型（默认 true）。' },
      },
      required: ['refs', 'prompt'],
    },
  },
  {
    name: 'supplier_agent_run',
    description: '启动带工具循环的第三方子 Agent（支持联网搜索 web_search/web_fetch，及工作区 list_dir/find_files/search_files/read_file/write_file/edit_file/delete_file/run_command）。',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: '模型标识（如 "prov_id::glm-5.3" 或模型名）。' },
        task: { type: 'string', description: '明确的子任务目标、文件范围与验收标准。' },
        cwd: { type: 'string', description: '可选：目标工作区的绝对路径（不传时以纯联网研究模式运行）。' },
        mode: { type: 'string', enum: ['read_only', 'workspace_write'], description: '权限模式：read_only（默认）或 workspace_write。' },
        allowCommands: { type: 'boolean', description: '是否在 workspace_write 模式下允许执行 run_command（默认 false）。' },
        allowWeb: { type: 'boolean', description: '是否启用联网工具 web_search 与 web_fetch（默认 true）。' },
        reasoning: { type: 'string', enum: ['', 'low', 'medium', 'high', 'xhigh'], description: '可选推理强度。' },
        system: { type: 'string', description: '可选覆盖默认系统提示词。' },
        maxTurns: { type: 'integer', description: '最大工具调用轮次（1-100，默认 30）。' },
        timeoutMs: { type: 'integer', description: '总超时毫秒数（5000-1200000，默认 300000）。' },
        includeReasoning: { type: 'boolean', description: '是否返回完整思考流（默认 false）。' },
      },
      required: ['ref', 'task'],
    },
  },
  {
    name: 'supplier_agent_continue',
    description: '基于已有 sessionId 续接第三方子 Agent 会话（支持跨进程恢复持久化的历史会话）。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'supplier_agent_run 返回的 sessionId。' },
        prompt: { type: 'string', description: '追加指令或返工要求。' },
        maxTurns: { type: 'integer', description: '本轮最大工具轮次（1-100，默认 30）。' },
        timeoutMs: { type: 'integer', description: '本轮超时毫秒数（5000-1200000，默认 300000）。' },
        includeReasoning: { type: 'boolean', description: '是否返回完整思考流（默认 false）。' },
      },
      required: ['sessionId', 'prompt'],
    },
  },
  {
    name: 'supplier_agent_status',
    description: '查询指定第三方子 Agent 会话的状态、工具调用轨迹、fileDiffs 与修改文件列表，或列出最近会话。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '可选；传入则返回该会话详情，不传则列出所有最近会话。' },
      },
    },
  },
]

function clampTimeout(ms, fallback = DEFAULT_CALL_TIMEOUT_MS) {
  const n = Number(ms)
  if (!Number.isFinite(n)) return fallback
  return Math.max(5000, Math.min(300_000, Math.floor(n)))
}

function isFallbackEligible(errText) {
  return /\b(?:429|500|502|503|504)\b|no_available_account|冷却|rate[ _-]?limit|overloaded|timeout|timed out|aborted/i.test(String(errText || ''))
}

async function askSingleWithFallback({
  ref,
  prompt,
  system = '',
  reasoning = '',
  includeReasoning = false,
  timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  autoFallback = true,
  excludeRefs = new Set(),
  providers,
  signal,
  healthStore = defaultHealthStore(),
}) {
  const resolved = resolveModelRef(ref, providers)
  const initialRef = `${resolved.id}::${resolved.model}`
  let activeRef = initialRef
  let fallbackFrom = ''

  if (autoFallback && isCoolingDown(initialRef, healthStore).cooling) {
    const fb = pickFallbackModel(initialRef, providers, { excludeRefs, storePath: healthStore })
    if (fb) {
      fallbackFrom = initialRef
      activeRef = fb.ref
      excludeRefs.add(fb.ref)
    }
  }

  const runOnce = async targetRef => {
    const perCallTimeout = AbortSignal.timeout(clampTimeout(timeoutMs))
    const combinedSignal = signal ? AbortSignal.any([signal, perCallTimeout]) : perCallTimeout
    const t0 = Date.now()
    try {
      const res = await completeTurn({
        ref: targetRef,
        messages: [{ role: 'user', content: prompt }],
        system,
        reasoning,
        signal: combinedSignal,
        providers,
      })
      const ms = Date.now() - t0
      recordSuccess(targetRef, ms, healthStore)
      const fullReasoning = res.reasoning || ''
      return {
        ref: targetRef,
        ...(fallbackFrom ? { fallbackFrom } : {}),
        ok: true,
        answer: res.text,
        ...(includeReasoning ? { reasoning: fullReasoning } : {}),
        reasoningChars: fullReasoning.length,
        ms,
      }
    } catch (error) {
      if (signal?.aborted) throw error
      const errMsg = redactText(error?.message || error, providers)
      recordFailure(targetRef, errMsg, healthStore)
      throw new Error(errMsg)
    }
  }

  try {
    return await runOnce(activeRef)
  } catch (err) {
    if (signal?.aborted) throw err
    const errMsg = redactText(err?.message || err, providers)
    if (autoFallback && !fallbackFrom && isFallbackEligible(errMsg)) {
      const fb = pickFallbackModel(activeRef, providers, { excludeRefs, storePath: healthStore })
      if (fb) {
        fallbackFrom = activeRef
        excludeRefs.add(fb.ref)
        return await runOnce(fb.ref)
      }
    }
    throw new Error(errMsg)
  }
}

async function callTool(name, args = {}, { onProgress } = {}) {
  const providers = loadCatalog()
  const healthStore = defaultHealthStore()
  if (name === 'supplier_list_models') {
    const healthMap = loadHealthStore(healthStore)
    const now = Date.now()
    const catalog = publicCatalog(providers).map(p => ({
      ...p,
      models: p.models.map(m => {
        const h = healthMap[m.ref]
        return {
          ...m,
          health: h ? {
            status: h.cooldownUntil > now ? 'cooldown' : (h.status || 'ok'),
            ewmaMs: h.ewmaMs || 0,
            cooldownRemainingMs: Math.max(0, (h.cooldownUntil || 0) - now),
            lastError: h.lastError || '',
          } : { status: 'untested', ewmaMs: 0, cooldownRemainingMs: 0 },
        }
      }),
    }))
    return {
      providers: catalog.length,
      models: catalog.reduce((sum, p) => sum + p.models.length, 0),
      mixConfig: loadMixConfig(),
      catalog,
    }
  }
  if (name === 'supplier_ask') {
    const prompt = String(args.prompt || '').trim()
    if (!prompt) throw new Error('prompt 不能为空')
    return askSingleWithFallback({
      ref: args.ref,
      prompt,
      system: String(args.system || ''),
      reasoning: String(args.reasoning || ''),
      includeReasoning: Boolean(args.includeReasoning),
      timeoutMs: args.timeoutMs,
      autoFallback: args.autoFallback !== false,
      providers,
      healthStore,
    })
  }
  if (name === 'supplier_parallel') {
    const refs = Array.isArray(args.refs) ? args.refs.map(String).filter(Boolean).slice(0, 8) : []
    const prompt = String(args.prompt || '').trim()
    if (!refs.length) throw new Error('refs 不能为空')
    if (!prompt) throw new Error('prompt 不能为空')
    const includeReasoning = Boolean(args.includeReasoning)
    const autoFallback = args.autoFallback !== false
    const quorum = Number(args.quorum) > 0 ? Math.min(refs.length, Math.floor(Number(args.quorum))) : 0

    const excludeRefs = new Set()
    for (const r of refs) {
      try {
        const res = resolveModelRef(r, providers)
        excludeRefs.add(`${res.id}::${res.model}`)
      } catch {}
    }

    const controllers = refs.map(() => new AbortController())
    const results = new Array(refs.length)
    let succeeded = 0
    let quorumAborted = false

    await Promise.all(refs.map(async (ref, idx) => {
      onProgress?.({ progress: idx + 1, total: refs.length, message: `并发询问 ${ref}` })
      try {
        const res = await askSingleWithFallback({
          ref,
          prompt,
          system: String(args.system || ''),
          reasoning: String(args.reasoning || ''),
          includeReasoning,
          timeoutMs: args.timeoutMs,
          autoFallback,
          excludeRefs,
          providers,
          signal: controllers[idx].signal,
          healthStore,
        })
        results[idx] = res
        succeeded++
        if (quorum && succeeded >= quorum && !quorumAborted) {
          quorumAborted = true
          controllers.forEach((c, j) => { if (j !== idx && !results[j]) c.abort('quorum_reached') })
        }
      } catch (err) {
        if (controllers[idx].signal.aborted && controllers[idx].signal.reason === 'quorum_reached') {
          results[idx] = { ref, ok: false, skipped: 'quorum_reached' }
        } else {
          results[idx] = { ref, ok: false, error: redactText(err?.message || err, providers) }
        }
      }
    }))

    return {
      ...(quorum ? { quorum, quorumReached: succeeded >= quorum } : {}),
      results,
    }
  }
  if (name === 'supplier_agent_run') {
    return runSupplierAgent({ ...args, includeReasoning: Boolean(args.includeReasoning), providers, onProgress, healthStore })
  }
  if (name === 'supplier_agent_continue') {
    return continueSupplierAgent({ ...args, includeReasoning: Boolean(args.includeReasoning), providers, onProgress, healthStore })
  }
  if (name === 'supplier_agent_status') {
    if (args.sessionId) {
      const session = getAgentSession(args.sessionId)
      if (!session) throw new Error(`session not found: ${args.sessionId}`)
      return session
    }
    return { sessions: listAgentSessions() }
  }
  throw new Error(`Unknown tool: ${name}`)
}

function sendMessage(msg, framing = 'line') {
  const json = JSON.stringify(msg)
  if (framing === 'cl') {
    const body = Buffer.from(json, 'utf8')
    process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`)
    process.stdout.write(body)
  } else {
    process.stdout.write(`${json}\n`)
  }
}

async function handleRequest(msg, framing) {
  if (!msg || typeof msg !== 'object') return
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== null && msg.id !== undefined
  const method = msg.method
  if (!hasId) return

  try {
    if (method === 'initialize') {
      sendMessage({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'agy-supplier-models', version: VERSION },
        },
      }, framing)
      return
    }
    if (method === 'ping') {
      sendMessage({ jsonrpc: '2.0', id: msg.id, result: {} }, framing)
      return
    }
    if (method === 'tools/list') {
      sendMessage({
        jsonrpc: '2.0',
        id: msg.id,
        result: { tools: TOOLS },
      }, framing)
      return
    }
    if (method === 'tools/call') {
      const toolName = msg.params?.name
      const toolArgs = msg.params?.arguments || {}
      const progressToken = msg.params?._meta?.progressToken
      const onProgress = (progressToken !== undefined && progressToken !== null)
        ? ({ progress, total, message }) => {
          sendMessage({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progressToken, progress, total, message },
          }, framing)
        }
        : undefined
      try {
        const result = await callTool(toolName, toolArgs, { onProgress })
        sendMessage({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            isError: false,
          },
        }, framing)
      } catch (error) {
        const errText = redactText(error?.message || error)
        sendMessage({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: errText }],
            isError: true,
          },
        }, framing)
      }
      return
    }
    sendMessage({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${method}` },
    }, framing)
  } catch (error) {
    sendMessage({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32603, message: redactText(error?.message || error) },
    }, framing)
  }
}

export function startMcpServer() {
  let buffer = Buffer.alloc(0)
  const drain = () => {
    while (buffer.length > 0) {
      let start = 0
      while (start < buffer.length && (buffer[start] === 0x0d || buffer[start] === 0x0a)) start++
      if (start > 0) buffer = buffer.subarray(start)
      if (!buffer.length) break

      if (buffer.subarray(0, 15).toString('ascii').toLowerCase() === 'content-length:') {
        const sepIdx = buffer.indexOf('\r\n\r\n')
        const lfSepIdx = sepIdx === -1 ? buffer.indexOf('\n\n') : -1
        const headerEnd = sepIdx !== -1 ? sepIdx : lfSepIdx
        const sepLen = sepIdx !== -1 ? 4 : 2
        if (headerEnd === -1) return
        const header = buffer.subarray(0, headerEnd).toString('ascii')
        const m = header.match(/content-length:\s*(\d+)/i)
        if (!m) {
          buffer = buffer.subarray(headerEnd + sepLen)
          continue
        }
        const len = Number(m[1])
        const total = headerEnd + sepLen + len
        if (buffer.length < total) return
        const body = buffer.subarray(headerEnd + sepLen, total).toString('utf8')
        buffer = buffer.subarray(total)
        try {
          void handleRequest(JSON.parse(body), 'cl')
        } catch (err) {
          console.error('[agy-supplier-mcp] invalid Content-Length JSON:', err?.message || err)
        }
        continue
      }

      const nlIdx = buffer.indexOf(0x0a)
      if (nlIdx === -1) return
      const line = buffer.subarray(0, nlIdx).toString('utf8').trim()
      buffer = buffer.subarray(nlIdx + 1)
      if (!line) continue
      try {
        void handleRequest(JSON.parse(line), 'line')
      } catch (err) {
        console.error('[agy-supplier-mcp] invalid JSON line:', err?.message || err)
      }
    }
  }

  process.stdin.on('data', chunk => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])
    drain()
  })
  process.stdin.on('end', () => {
    process.exit(0)
  })
}

startMcpServer()
