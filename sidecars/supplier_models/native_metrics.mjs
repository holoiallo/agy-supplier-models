// Serialized into the renderer. No dependency on the optional host at module load.
export function createNativeMetrics({ state, conversationId, history, modelByRef, host = globalThis }) {
  function contextDetails(recent, used) {
    const names = { messages: 'Chat Messages', system: 'System Prompt', tools: 'Tools',
      mcp: 'MCP Tools', skills: 'Skills', rules: 'Rules', plugins: 'Plugins', subagents: 'Subagents' }
    const groups = new Map()
    for (const row of recent?.breakdown || []) {
      if (!Object.hasOwn(names, row.key) || !(row.tokens > 0)) continue
      if (!groups.has(row.key)) groups.set(row.key, { key: row.key, label: names[row.key], estimated: true, tokens: 0, children: [] })
      const group = groups.get(row.key)
      group.tokens += row.tokens
      group.children.push({ label: row.label, tokens: row.tokens })
    }
    const categories = [...groups.values()]
    const detailed = categories.length > 0 && categories.reduce((n, c) => n + c.tokens, 0) === used
    if (!detailed) {
      categories.length = 0
      if (recent?.input) categories.push({ key: 'input', label: '输入上下文', tokens: recent.input })
      if (recent?.output) categories.push({ key: 'output', label: '本次输出', tokens: recent.output })
      if (!recent && used) categories.push({ key: 'messages', label: 'Chat Messages', tokens: used })
    }
    const cached = recent?.cached
    const known = Number.isSafeInteger(cached) && cached >= 0 && cached <= recent.input
    return { categories, ...(known && { cacheReadTokens: cached, inputTokens: recent.input - cached }) }
  }

  function composerMetrics(cid) {
    if (!cid || cid !== conversationId() || !state.selected?.ref) return null
    const ref = state.selected.ref
    const turns = history()
    const rows = turns.filter(t => t.ref === ref).map(t => state.liveTurns.get(t.id)?.turn || t)
    const last = rows.at(-1)
    if (!last) return { conversationId: cid, modelName: ref.split('::').at(-1), telemetry: {} }
    const limit = modelByRef(ref)?.contextWindow || null
    const samples = rows.flatMap(t => t.metrics || []).filter(Boolean)
    const tools = rows.flatMap(t => t.tools || [])
    const recent = last.metrics?.at(-1)
    // Legacy histories lack provider counts. Only approximate visible text;
    // never infer generation rate from wall time that includes tool runs.
    const estimate = text => Math.ceil((String(text || '').length + (String(text || '').match(/[^\x00-\x7f]/g)?.length || 0)) / 3)
    const used = recent ? recent.input + recent.output : turns.slice(0, turns.findIndex(t => t.id === last.id) + 1)
      .reduce((n, t) => n + estimate(t.prompt) + estimate(t.answer), 0)
    const legacySpeed = !recent && !last.pending && !last.tools?.length && last.durationMs > 0 && last.answer
      ? Math.round(estimate(last.answer) * 10000 / last.durationMs) / 10 : null
    const sum = key => samples.reduce((n, m) => n + (m[key] || 0), 0)
    const firsts = samples.filter(m => m.ttft != null)
    const input = sum('input'), output = sum('output'), ms = sum('generation')
    const cacheKnown = samples.length > 0 && samples.every(m => Number.isSafeInteger(m.cached) && m.cached >= 0 && m.cached <= m.input)
    const cached = cacheKnown ? sum('cached') : null
    return { conversationId: cid, modelName: ref.split('::').at(-1),
      contextWindow: { ...contextDetails(recent, used), usedTokens: used, maxTokens: limit, estimated: !recent || recent.estimated },
      telemetry: { latestTps: recent?.tps ?? legacySpeed, speedEstimated: !recent || recent.speedEstimated,
        estimated: !recent || samples.some(m => m.estimated),
        cacheReadTokens: cached, inputTokens: samples.length ? input - (cached ?? 0) : null, outputTokens: samples.length ? output : null,
        totalTokens: samples.length ? input + output : null, modelTimeMs: sum('elapsed') || null,
        toolCount: tools.length, toolTimeMs: tools.reduce((n, t) => n + (t.elapsedMs || 0), 0) || null,
        tps: ms ? Math.round(output * 10000 / ms) / 10 : null,
        peakTps: samples.reduce((n, m) => Math.max(n, m.tps || 0), 0) || null,
        avgTtftMs: firsts.length ? Math.round(sum('ttft') / firsts.length) : null,
        requestCount: samples.length, errorCount: rows.filter(t => t.error).length,
        turnCount: rows.length, stepCount: rows.reduce((n, t) => {
          let offset = 0
          for (const round of t.steps || []) if (round.answerEnd > offset) { n++; offset = round.answerEnd }
          return n + 2 + (t.tools?.length || 0)
        }, 0) } }
  }

  const ready = 'agy-powertools:metrics-ready'
  let api, registration, activeId, lease
  // The host can terminate the sidecar without a shutdown callback. Renew from
  // the existing marker check, without adding a second poll or disposing chat.
  function heartbeat() {
    host.clearTimeout?.(lease)
    lease = host.setTimeout?.(() => {
      try { registration?.dispose() } catch {}
      registration = api = null
      lease = null
    }, 15000)
    connect()
  }
  function connect() {
    const next = host.__agyPowertools?.metrics
    if (lease === null || !next || next.apiVersion !== 1 || next === api) return
    try {
      const handle = next.registerProvider({ id: 'agy-supplier-models', apiVersion: 1,
        getSnapshot: ({ conversationId: cid }) => composerMetrics(cid) })
      registration?.dispose()
      registration = handle
      api = next
    } catch { /* An optional metrics extension must never block model execution. */ }
  }
  function refresh(immediate = true) {
    const cid = conversationId()
    try {
      if (activeId && activeId !== cid) registration?.invalidate(activeId, { immediate: true })
      activeId = cid
      registration?.invalidate(cid, { immediate })
    } catch { /* May be unloading. */ }
  }
  function dispose() {
    host.clearTimeout?.(lease)
    host.removeEventListener?.(ready, connect)
    try { registration?.dispose() } catch {}
    registration = api = null
  }
  host.addEventListener?.(ready, connect)
  heartbeat()
  return { refresh, dispose, heartbeat }
}
