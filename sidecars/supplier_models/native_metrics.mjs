// Serialized into the renderer. No dependency on the optional host at module load.
export function createNativeMetrics({ state, conversationId, history, modelByRef, host = globalThis }) {
  function contextDetails(recent, used) {
    const names = { messages: 'Chat Messages', system: 'System Prompt', tools: 'Tools',
      mcp: 'MCP Tools', skills: 'Skills', rules: 'Rules', plugins: 'Plugins', subagents: 'Subagents' }
    const groups = new Map()
    for (const row of recent?.breakdown || []) {
      if (row.label === '本次输出') continue // pre-input-only history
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
      if (!recent && used) categories.push({ key: 'messages', label: 'Chat Messages', tokens: used })
    }
    const cached = recent?.cached
    const known = Number.isSafeInteger(cached) && cached >= 0 && cached <= recent.input
    return { categories, ...(known && { cacheReadTokens: cached, inputTokens: recent.input - cached }) }
  }

  function composerMetrics(cid) {
    if (!cid || cid !== conversationId() || !state.selected?.ref) return null
    // ref contains the exact provider ID and requested model, not the display label.
    const ref = state.selected.ref
    const modelName = ref.includes('::') ? ref.slice(ref.indexOf('::') + 2) : ref
    const rows = history().map(t => state.liveTurns.get(t.id)?.turn || t).filter(t => t.ref === ref)
    const last = rows.at(-1)
    if (!last) return { conversationId: cid, modelName, telemetry: {} }
    const limit = modelByRef(ref)?.contextWindow || null
    const samples = [], details = []
    for (const turn of rows) {
      for (const m of turn.metrics || []) {
        if (!m) continue
        samples.push(m)
        const cached = Number.isSafeInteger(m.cached) && m.cached >= 0 && m.cached <= m.input ? m.cached : undefined
        details.push({ model: modelName, responseModel: m.responseModel,
          timestampMs: m.timestampMs ?? turn.at, durationMs: m.elapsed, streamingMs: m.streamingMs,
          tpsDurationMs: m.generation, tps: m.tps, ttftMs: m.ttft, costUsd: m.costUsd,
          inputTokens: m.input - (cached ?? 0), cacheReadTokens: cached, outputTokens: m.output,
          thinkingTokens: m.thinking })
      }
    }
    const tools = rows.flatMap(t => t.tools || [])
    // Keep context tied to one request. A provisional estimate must not
    // replace measured input, including when a new user turn has just begun.
    const measured = m => m?.input > 0 && (!m.estimated || m.inputConfirmed === true)
    const recent = samples.findLast(measured) ?? samples.at(-1)
    const latest = samples.at(-1)
    // Legacy histories lack provider counts. Only approximate visible text;
    // never infer generation rate from wall time that includes tool runs.
    const estimate = text => Math.ceil((String(text || '').length + (String(text || '').match(/[^\x00-\x7f]/g)?.length || 0)) / 3)
    const used = recent ? recent.input : rows
      .reduce((n, t) => n + estimate(t.prompt) + estimate(t.answer), 0)
    const legacySpeed = last && !recent && !last.pending && !last.tools?.length && last.durationMs > 0 && last.answer
      ? Math.round(estimate(last.answer) * 10000 / last.durationMs) / 10 : null
    const sum = key => samples.reduce((n, m) => n + (m[key] || 0), 0)
    const firsts = samples.filter(m => m.ttft != null)
    const input = sum('input'), output = sum('output'), ms = sum('generation')
    // Never interpret unreported cache as a miss. Use paired counters from
    // measured requests only; totals still include all captured requests.
    const known = samples.filter(m => Number.isSafeInteger(m.cached) && m.cached >= 0 && m.cached <= m.input)
    const cached = known.length ? known.reduce((n, m) => n + m.cached, 0) : null
    const knownInput = known.reduce((n, m) => n + m.input, 0)
    return { conversationId: cid, modelName, requests: details,
      contextWindow: { ...contextDetails(recent, used), usedTokens: used, maxTokens: limit, estimated: !measured(recent) },
      telemetry: { partialCoverage: rows.some(t => !t.pending && !t.metrics?.length),
        cachePartialCoverage: known.length !== samples.length,
        thinkingTokens: samples.some(m => m.thinking != null) ? sum('thinking') : null,
        latestTps: latest?.tps ?? legacySpeed, speedEstimated: !latest || latest.speedEstimated,
        estimated: !latest || samples.some(m => m.estimated),
        cacheReadTokens: cached, cacheSampleInputTokens: known.length ? knownInput : null,
        inputTokens: known.length === samples.length && samples.length ? input - cached : cached == null && samples.length ? input : null, outputTokens: samples.length ? output : null,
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
  let activityApi, activity
  function disconnectActivity() {
    try { activity?.dispose() } catch {}
    activity = activityApi = null
  }
  function connectActivity() {
    const next = host.__agyPowertools?.activity
    if (next === activityApi) return
    disconnectActivity()
    if (next?.apiVersion !== 1) return
    try {
      activity = next.registerProvider({ id: 'agy-supplier-models', apiVersion: 1 })
      activityApi = next
      // Restore only live requests, never replay historical completions.
      for (const [id, cid] of state.requestConversations) activity.start(cid, id)
    } catch { disconnectActivity() }
  }
  function report(cid, id, outcome) {
    try {
      if (outcome === 'started') activity?.start(cid, id)
      else activity?.finish(cid, id, outcome)
    } catch { /* Optional extension must not interrupt a turn. */ }
  }
  let api, registration, activeId, lease
  // The host can terminate the sidecar without a shutdown callback. Renew from
  // the existing marker check, without adding a second poll or disposing chat.
  function heartbeat() {
    host.clearTimeout?.(lease)
    lease = host.setTimeout?.(() => {
      try { registration?.dispose() } catch {}
      registration = api = null
      disconnectActivity()
      lease = null
    }, 15000)
    connect()
  }
  function connect() {
    if (lease !== null) connectActivity()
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
    disconnectActivity()
    host.clearTimeout?.(lease)
    host.removeEventListener?.(ready, connect)
    try { registration?.dispose() } catch {}
    registration = api = null
  }
  host.addEventListener?.(ready, connect)
  heartbeat()
  return { refresh, dispose, heartbeat, report }
}
