// Allowlisted metrics only: never send a provider payload, prompt or tool arguments to the UI.
export function usageOf(event) {
  const u = event?.response?.usage ?? event?.usage ?? event?.message?.usage ?? event?.usageMetadata
  const model = event?.response?.model ?? event?.message?.model ?? event?.modelVersion ?? event?.model
  const usd = u?.cost_usd ?? event?.response?.cost_usd ?? event?.cost_usd
  const metadata = {
    ...(typeof model === 'string' && /^[a-zA-Z0-9._:/@-]{1,128}$/.test(model) && { responseModel: model }),
    ...(Number.isFinite(usd) && usd >= 0 && { costUsd: usd }),
  }
  if (!u) return Object.keys(metadata).length ? metadata : undefined
  const thinking = u.output_tokens_details?.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens ?? u.thoughtsTokenCount
  const input = u.input_tokens ?? u.prompt_tokens ?? u.promptTokenCount
  const output = u.output_tokens ?? u.completion_tokens ?? u.candidatesTokenCount
  const count = n => Number.isSafeInteger(n) && n >= 0
  const cached = u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens ?? u.cache_read_input_tokens ?? u.cachedContentTokenCount
  return {
    ...metadata,
    ...(count(thinking) && { thinking }),
    ...(count(cached) && { cached }),
    ...(count(input) && { input: input + (count(u.cache_read_input_tokens) ? u.cache_read_input_tokens : 0) + (count(u.cache_creation_input_tokens) ? u.cache_creation_input_tokens : 0) }),
    ...(count(output) && { output: output + (count(u.thoughtsTokenCount) ? u.thoughtsTokenCount : 0) }),
  }
}

// A new clock per upstream attempt excludes tools, backoff and previous stages.
export function meterRequest(call, publish, now = Date.now) {
  return async options => {
    const start = now(), usage = {}
    let first, last, units = 0, published = -Infinity
    const toolLengths = new Map()
    let weights = [], inputEstimate = 0
    function onRequest(body) {
      weights = requestWeights(body)
      inputEstimate = Math.ceil(weights.reduce((sum, row) => sum + row.weight, 0) / 3)
    }
    const sample = final => {
      const elapsed = now() - start
      const output = usage.output ?? Math.ceil((units + [...toolLengths.values()].reduce((a,b) => a+b, 0)) / 3)
      const generation = first == null ? 0 : last - first
      const ms = generation >= 100 ? generation : elapsed
      const input = usage.input ?? inputEstimate
      publish({ input, output, elapsed, generation: ms, timestampMs: start, streamingMs: generation,
        ...(usage.responseModel && { responseModel: usage.responseModel }),
        ...(usage.costUsd != null && { costUsd: usage.costUsd }),
        ...(usage.thinking <= output && { thinking: usage.thinking }),
        ...(weights.length && { breakdown: allocateContext(weights, input) }),
        ...(usage.cached <= usage.input && { cached: usage.cached }),
        ...(first != null && { ttft: first - start }),
        ...(ms > 0 && output > 0 && { tps: Math.round(output * 10000 / ms) / 10 }),
        ...(usage.input != null && usage.output == null && { inputConfirmed: true }),
        estimated: usage.input == null || usage.output == null,
        speedEstimated: usage.output == null || generation < 100 }, final)
    }
    const track = fn => (text, ...rest) => {
      last = now(); first ??= last
      units += text.length + (text.match(/[^\x00-\x7f]/g)?.length || 0)
      if (last - start >= 100 && last - published >= 500) { published = last; sample(false) }
      fn?.(text, ...rest)
    }
    const result = await call({ ...options, onRequest, onUsage: u => Object.assign(usage, u),
      onDelta: track(options.onDelta), onReasoning: track(options.onReasoning),
      onToolDelta: info => {
        last = now(); first ??= last
        toolLengths.set(info.id || info.index, info.argsChars || 0)
        if (last - start >= 100 && last - published >= 500) { published = last; sample(false) }
        options.onToolDelta?.(info)
      } })
    sample(true)
    return result
  }
}

// Classify the final wire body, not the installed plugin/skill inventory.
// Only fixed labels and protocol tool identifiers can leave this module.
const labels = { messages: 'Chat Messages', system: 'System Prompt', tools: 'Tools',
  mcp: 'MCP Tools', skills: 'Skills', rules: 'Rules', plugins: 'Plugins', subagents: 'Subagents' }
const childLabels = new Set(['用户输入', '助手回复', '工具调用', '工具结果', '本次输出', '基础指令', '运行环境与工具指令', '注入内容'])
const toolName = /^[a-zA-Z0-9_.-]{1,128}$/

export function requestWeights(body) {
  const groups = new Map()
  function add(key, name, value) {
    if (!value) return
    const text = typeof value === 'string' ? value : JSON.stringify(value, (k, v) =>
      typeof v === 'string' && (v.startsWith('data:image/') || k === 'data' && v.length > 4096) ? '[media]' : v)
    const weight = text.length + (text.match(/[^\x00-\x7f]/g)?.length || 0)
    if (!groups.has(key)) groups.set(key, new Map())
    const children = groups.get(key)
    children.set(name, (children.get(name) || 0) + weight)
  }
  function system(value) {
    if (!value) return
    const text = typeof value === 'string' ? value : Array.isArray(value) ? value.map(p => p.text || '').join('\n') : JSON.stringify(value)
    const rest = text.replace(/<(skills|rules|plugins|subagents)>([\s\S]*?)<\/\1>/gi, (_, key, section) => {
      add(key.toLowerCase(), '注入内容', section.trim())
      return ''
    })
    const [base, ...extra] = rest.trim().split('\n')
    add('system', '基础指令', base)
    add('system', '运行环境与工具指令', extra.join('\n'))
  }
  system(body.instructions ?? body.system ?? body.systemInstruction?.parts)
  for (const m of body.input ?? body.messages ?? body.contents ?? []) {
    if (['system','developer'].includes(m.role)) { system(m.content); continue }
    const parts = m.parts ?? m.content
    const result = m.role === 'tool' || m.type === 'function_call_output' || (Array.isArray(parts) && parts.some(p => p.type === 'tool_result' || p.functionResponse))
    const call = m.type === 'function_call' || m.tool_calls?.length || (Array.isArray(parts) && parts.some(p => p.type === 'tool_use' || p.functionCall))
    add('messages', result ? '工具结果' : call ? '工具调用' : ['assistant','model'].includes(m.role) ? '助手回复' : '用户输入', m)
  }
  for (const tool of body.tools ?? []) {
    for (const def of tool.functionDeclarations ?? [tool]) {
      const name = def.function?.name ?? def.name ?? ''
      add(/^mcp_/i.test(name) || def.type === 'mcp' ? 'mcp' : 'tools', toolName.test(name) ? name : '注入内容', def)
    }
  }
  return [...groups].flatMap(([key, children]) => [...children].map(([label, weight]) => ({ key, label, weight })))
}

// Cumulative rounding keeps child and parent totals equal to the provider counts.
export function allocateContext(weights, input) {
  const total = weights.reduce((n, w) => n + w.weight, 0)
  if (!total) return []
  let sum = 0, allocated = 0
  const rows = weights.map(({key, label, weight}) => {
    sum += weight
    const end = Math.round(input * sum / total)
    const tokens = end - allocated
    allocated = end
    return { key, label, tokens }
  }).filter(row => row.tokens > 0)
  return rows
}

export function cleanContext(rows) {
  if (!Array.isArray(rows)) return []
  return rows.slice(0, 512).filter(r => r && Object.hasOwn(labels, r.key) && typeof r.label === 'string' &&
    (childLabels.has(r.label) || (['tools','mcp'].includes(r.key) && toolName.test(r.label))) &&
    Number.isSafeInteger(r.tokens) && r.tokens > 0).map(({key, label, tokens}) => ({key, label, tokens}))
}
