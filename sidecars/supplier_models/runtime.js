(({ locale, setting, t, diagnostic }) => {
  const VERSION = '1.6.1'
  if (globalThis.__agySupplier?.version === VERSION && globalThis.__agySupplier.locale === locale && globalThis.__agySupplier.localeSetting === setting) { globalThis.__agySupplier.ping?.(); return 'already-installed' }
  globalThis.__agySupplier?.dispose?.()

  const MIX_KEY = 'agySupplierMixConfig'
  const CHAT_TOOLS = [
    { value: 'off', label: t("关闭") },
    { value: 'web_readonly', label: t("联网+只读") },
    { value: 'full', label: t("联网+读写") },
  ]
  const EFFORTS = [
    { value: '', label: t("默认"), hint: t("供应商默认") },
    { value: 'low', label: t("低") },
    { value: 'medium', label: t("中") },
    { value: 'high', label: t("高") },
    { value: 'xhigh', label: t("最高") },
  ]

  const state = {
    version: VERSION,
    catalog: [],
    selected: null,
    reasoning: '',
    pendingReasoning: null,
    mixConfig: { blindReviewMix: false, swarmMix: false, chatToolsMode: 'web_readonly' },
    pending: new Set(),
    requestConversations: new Map(),
    liveTurns: new Map(),
    stopTimers: new Map(),
    watchdogs: new Map(),
    observers: [],
    timer: null,
    landingTimer: null,
    lastConversationId: '',
    bridgeReady: false,
    creating: false,
  }

  const conversationId = () => {
    const match = location.pathname.match(/\/c\/([a-zA-Z0-9_-]+)/)
    return match ? match[1] : location.pathname
  }
  const selectionKeyFor = (convId = conversationId()) => `agySupplierSelection:${convId}`
  const historyKeyFor = (convId = conversationId()) => `agySupplierHistory:${convId}`
  const selectionKey = () => selectionKeyFor(conversationId())
  const historyKey = () => historyKeyFor(conversationId())
  const reasoningKey = ref => `agySupplierReasoning:${ref}`
  const findTrigger = () => document.querySelector('[data-testid="model-selector-trigger"]')
  const findComposer = () => document.querySelector('[data-testid="agent-input-box"]')
  const findEditor = () => findComposer()?.querySelector('[contenteditable="true"][data-lexical-editor="true"]')
  const hasConversationView = () => Boolean(document.querySelector('[data-testid="conversation-view"]'))
  const allModels = () => state.catalog.flatMap(p => (p.models || []).map(m => ({ ...m, providerId: p.id, providerName: p.name })))
  const modelByRef = ref => allModels().find(m => m.ref === ref) || null
  const effortLabel = value => EFFORTS.find(option => option.value === (value || ''))?.label || t("默认")
  const safeEscape = s => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') ? CSS.escape(String(s)) : String(s).replace(/["\\]/g, '\\$&')

  function fiberValue(anchor, predicate) {
    const fiber = anchor?.[Object.keys(anchor).find(key => key.startsWith('__reactFiber$'))]
    for (let node = fiber; node; node = node.return) {
      const value = node.tag === 10 ? node.memoizedProps?.value : undefined
      if (value && predicate(value)) return value
    }
    return null
  }
  function nativeService() {
    return fiberValue(findComposer(), value => typeof value.startCascade === 'function' && typeof value.sendUserCascadeMessage === 'function')
  }
  function nativeRouter() {
    return fiberValue(findComposer(), value => typeof value.navigate === 'function' && typeof value.buildRouteTree === 'function')
  }
  function canCreateConversation() {
    return Boolean(nativeService()?.startCascade && nativeRouter()?.navigate)
  }

  function clearLandingStatus() {
    if (state.landingTimer) { clearTimeout(state.landingTimer); state.landingTimer = null }
    document.querySelectorAll('[data-agy-supplier-status]').forEach(el => el.remove())
  }
  function showLandingStatus(text, error = false, { timeoutMs } = {}) {
    if (state.landingTimer) { clearTimeout(state.landingTimer); state.landingTimer = null }
    let node = document.querySelector('[data-agy-supplier-status]')
    if (!node) {
      node = document.createElement('div')
      node.setAttribute('data-agy-supplier-status', '')
      node.setAttribute('data-agy-ext-root', 'true')
      node.setAttribute('translate', 'no')
      document.body.appendChild(node)
    }
    node.replaceChildren()
    const msg = document.createElement('span')
    msg.className = 'agy-supplier-status-text'
    msg.textContent = text
    const close = document.createElement('button')
    close.type = 'button'
    close.className = 'agy-supplier-status-close'
    close.setAttribute('data-agy-supplier-close-status', '')
    close.setAttribute('aria-label', t("关闭提示"))
    close.textContent = '×'
    node.append(msg, close)
    if (error) node.setAttribute('data-error', '')
    else node.removeAttribute('data-error')
    const delay = timeoutMs === undefined ? (error ? 8000 : 4000) : timeoutMs
    if (delay > 0) {
      state.landingTimer = setTimeout(() => {
        state.landingTimer = null
        clearLandingStatus()
      }, delay)
    }
    return node
  }

  function nativeAgentState() {
    const context = fiberValue(findComposer(), value => value?.cascadeContext?.state?.agentStateProvider)
    return context?.cascadeContext?.state?.agentStateProvider?.getState?.()
  }
  function userStepText(value) {
    const direct = String(value?.userResponse || '').trim()
    if (direct) return direct
    const items = Array.isArray(value?.items) ? value.items : []
    return items
      .map(item => item?.chunk?.case === 'text' ? item.chunk.value : '')
      .filter(Boolean)
      .join('\n')
      .trim()
  }
  function dialogFromSteps(steps) {
    if (!Array.isArray(steps) || !steps.length) return []
    const messages = []
    let pendingUser = ''
    let lastAnswer = ''
    const flush = () => {
      if (!pendingUser) return
      messages.push({ role: 'user', content: pendingUser })
      if (lastAnswer.trim()) messages.push({ role: 'assistant', content: lastAnswer.trim() })
      pendingUser = ''
      lastAnswer = ''
    }
    for (const step of steps) {
      const kind = step?.step?.case
      const value = step?.step?.value
      if (kind === 'userInput') {
        flush()
        pendingUser = userStepText(value)
      } else if (kind === 'plannerResponse' && pendingUser) {
        const text = String(value?.modifiedResponse || value?.response || '').trim()
        if (text) lastAnswer = text
      }
    }
    flush()
    return messages
  }
  function collectNativeDialog() {
    return dialogFromSteps(nativeAgentState()?.trajectorySlice?.stepsInSlice)
  }
  async function collectNativeDialogFull() {
    const local = collectNativeDialog()
    if (conversationId() === '/') return local
    const service = nativeService()
    if (typeof service?.getCascadeTrajectory !== 'function') return local
    try {
      const response = await service.getCascadeTrajectory({ cascadeId: conversationId() })
      const steps = response?.trajectory?.steps
      const full = dialogFromSteps(steps)
      return full.length >= local.length ? full : local
    } catch {
      return local
    }
  }
  function collectDomDialog() {
    const nodes = [...document.querySelectorAll('[data-testid="user-input-step"],[data-testid="agent-response"]')]
      .filter(node => !node.parentElement?.closest('[data-testid="agent-response"]'))
    const messages = []
    for (const node of nodes) {
      const raw = String(node.innerText || '').trim()
      if (!raw) continue
      if (node.getAttribute('data-testid') === 'user-input-step') {
        const text = raw.replace(/\n(?:\d+\s*[smh]|刚刚)\s*ago\s*$/i, '').replace(/\n(?:刚刚|几秒前)\s*$/u, '').trim()
        if (text) messages.push({ role: 'user', content: text })
      } else {
        const text = raw.replace(/^助手回复\s*/u, '').replace(/^用时\s+[^\n]*\n?/u, '').replace(/^思考了\s+[^\n]*\n?/u, '').trim()
        if (text) messages.push({ role: 'assistant', content: text })
      }
    }
    return messages
  }
  async function nativeDialogMessages() {
    const native = await collectNativeDialogFull()
    return native.length ? native : collectDomDialog()
  }

  function selectedLandingProject() {
    const store = fiberValue(findComposer(), v => typeof v?.store?.getState === 'function')?.store
    try {
      const state = store?.getState()
      const urlProject = new URLSearchParams(location.search || '').get('project')
      const selection = state?.newConvoResourceSelector
      if (urlProject === 'outside-of-project' || (!urlProject && selection?.isMagicWorkspaceSelected)) return null
      const projectId = urlProject || (selection?.lastLocalSelection?.kind === 'project'
        ? selection.lastLocalSelection.id
        : selection?.lastSelectedProjectId)
      if (!projectId || projectId === 'outside-of-project') return null
      const match = state?.sidebarProjects?.projects?.find(project => project?.id === projectId)
      if (!Array.isArray(match?.folderUris)) return null
      const workspaceUris = match.folderUris.flatMap(uri => {
        if (typeof uri !== 'string') return []
        const normalized = uri.trim().replace(/^file:\/\/\/([a-zA-Z])%3A/i, 'file:///$1:')
        return /^file:\/\/\/[^/]/i.test(normalized) || /^file:\/\/\/\//i.test(normalized) ? [normalized] : []
      })
      return workspaceUris.length ? { projectId, workspaceUris } : null
    } catch { return null }
  }

  async function createLandingConversation(prompt = '', selectionRef = '') {
    const service = nativeService()
    const router = nativeRouter()
    if (!service?.startCascade || !router?.navigate) throw new Error(t("当前页面无法自动创建会话"))
    const id = crypto.randomUUID()
    if (selectionRef) {
      try { localStorage.setItem(selectionKeyFor(id), selectionRef) } catch {}
    }
    const project = selectedLandingProject()
    await service.startCascade({
      cascadeId: id, trajectoryType: 2, source: 1,
      ...(project ? { workspaceUris: project.workspaceUris } : {}),
    })
    const route = { to: `/c/${id}` }
    if (project) route.search = prev => ({ ...prev, project: project.projectId })
    await router.navigate(route)
    for (let i = 0; i < 60; i++) {
      if (hasConversationView()) {
        await new Promise(resolve => setTimeout(resolve, 250))
        const title = String(prompt || '').replace(/\s+/g, ' ').trim().slice(0, 60)
        if (title && typeof service.updateConversationAnnotations === 'function') {
          try { await service.updateConversationAnnotations([id], { title }, true) } catch {}
        }
        return id
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error(t("会话已创建，但聊天界面未加载"))
  }

  function loadSelection(convId = conversationId()) {
    try {
      const ref = localStorage.getItem(selectionKeyFor(convId))
      if (!ref) return null
      return modelByRef(ref) || { ref, label: ref.replace('::', ' / '), providerId: ref.split('::')[0], model: ref.split('::')[1] }
    } catch { return null }
  }
  function loadReasoning(ref) {
    if (!ref) return ''
    try {
      const value = localStorage.getItem(reasoningKey(ref)) || ''
      return EFFORTS.some(option => option.value === value) ? value : ''
    } catch { return '' }
  }
  function saveSelection(selection) {
    state.selected = selection
    if (selection && state.pendingReasoning !== null) {
      const chosen = EFFORTS.some(o => o.value === state.pendingReasoning) ? state.pendingReasoning : ''
      state.reasoning = chosen
      try {
        if (chosen) localStorage.setItem(reasoningKey(selection.ref), chosen)
        else localStorage.removeItem(reasoningKey(selection.ref))
      } catch {}
      state.pendingReasoning = null
    } else {
      state.reasoning = loadReasoning(selection?.ref)
    }
    try {
      if (selection) localStorage.setItem(selectionKey(), selection.ref)
      else localStorage.removeItem(selectionKey())
    } catch {}
    applyTrigger()
    refreshMenu(true)
  }
  function setReasoning(value) {
    const normalized = EFFORTS.some(option => option.value === value) ? value : ''
    if (!state.selected) {
      state.pendingReasoning = normalized
      refreshMenu(true)
      return
    }
    state.reasoning = normalized
    state.pendingReasoning = null
    try {
      if (state.reasoning) localStorage.setItem(reasoningKey(state.selected.ref), state.reasoning)
      else localStorage.removeItem(reasoningKey(state.selected.ref))
    } catch {}
    applyTrigger()
    refreshMenu(true)
  }
  function clearSupplierSelection() {
    if (!state.selected && state.pendingReasoning === null) return
    state.selected = null
    state.reasoning = ''
    state.pendingReasoning = null
    try { localStorage.removeItem(selectionKey()) } catch {}
    setTimeout(() => {
      applyTrigger()
      refreshMenu(true)
    }, 0)
  }
  function readHistory(key = historyKey()) {
    try {
      const value = JSON.parse(localStorage.getItem(key) || '[]')
      return Array.isArray(value) ? value.filter(x => x && typeof x === 'object') : []
    } catch { return [] }
  }
  function writeHistory(history, key = historyKey()) {
    try { localStorage.setItem(key, JSON.stringify(history.slice(-80))) } catch {}
  }
  function loadMixConfigLocal() {
    try {
      const parsed = JSON.parse(localStorage.getItem(MIX_KEY) || '{}')
      const mode = CHAT_TOOLS.some(t => t.value === parsed?.chatToolsMode) ? parsed.chatToolsMode : 'web_readonly'
      return { blindReviewMix: Boolean(parsed?.blindReviewMix), swarmMix: Boolean(parsed?.swarmMix), chatToolsMode: mode }
    } catch {
      return { blindReviewMix: false, swarmMix: false, chatToolsMode: 'web_readonly' }
    }
  }
  function saveMixConfigLocal(cfg) {
    const mode = CHAT_TOOLS.some(t => t.value === cfg?.chatToolsMode) ? cfg.chatToolsMode : (state.mixConfig?.chatToolsMode || 'web_readonly')
    const next = { blindReviewMix: Boolean(cfg?.blindReviewMix), swarmMix: Boolean(cfg?.swarmMix), chatToolsMode: mode }
    state.mixConfig = next
    try { localStorage.setItem(MIX_KEY, JSON.stringify(next)) } catch {}
    return next
  }
  function toggleMixConfig(key) {
    if (key !== 'blindReviewMix' && key !== 'swarmMix') return
    const next = saveMixConfigLocal({ ...state.mixConfig, [key]: !state.mixConfig[key] })
    try { globalThis.__agySupplierBridge?.(JSON.stringify({ type: 'setMixConfig', ...next })) } catch {}
    applyTrigger()
    refreshMenu(true)
  }
  function setChatToolsMode(mode) {
    if (!CHAT_TOOLS.some(t => t.value === mode)) return
    const next = saveMixConfigLocal({ ...state.mixConfig, chatToolsMode: mode })
    try { globalThis.__agySupplierBridge?.(JSON.stringify({ type: 'setMixConfig', ...next })) } catch {}
    refreshMenu(true)
  }
  const uid = () => `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`

  function css() {
    if (document.getElementById('agy-supplier-style')) return
    const style = document.createElement('style')
    style.id = 'agy-supplier-style'
    style.textContent = `
      [data-agy-supplier-active="true"]{font-size:0!important;gap:0!important}
      [data-agy-supplier-active="true"] > *:not(.agy-supplier-selected-label){display:none!important}
      [data-agy-supplier-mix-on="true"]:not([data-agy-supplier-active="true"]){position:relative}
      [data-agy-supplier-mix-on="true"]:not([data-agy-supplier-active="true"])::after{content:'';position:absolute;top:2px;right:2px;width:6px;height:6px;border-radius:50%;background:#16a34a;border:1px solid var(--card,var(--background,#fff));pointer-events:none}
      .agy-supplier-selected-label{display:flex;align-items:center;gap:6px;min-width:0;max-width:240px;font-size:13px!important;line-height:18px!important}
      .agy-supplier-selected-label b{width:6px;height:6px;border-radius:50%;background:#16a34a;flex:none}
      .agy-supplier-selected-label span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .agy-supplier-selected-label span::after{content:attr(data-agy-label)}
      [data-agy-supplier-menu]{border-top:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 12%,transparent));margin-top:4px;padding:6px 4px 8px;display:flex;flex-direction:column;gap:2px;min-height:0}
      [data-agy-supplier-heading]{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:2px 8px 4px;font-size:11px;line-height:16px;color:var(--muted-foreground,#71717a);font-weight:500}
      [data-agy-supplier-heading] small{font-size:11px;font-weight:400;font-variant-numeric:tabular-nums;opacity:.85}
      [data-agy-supplier-mix-box]{display:flex;flex-direction:column;gap:4px;padding:0 0 8px;border-bottom:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 12%,transparent));margin-bottom:4px}
      [data-agy-supplier-menu] .agy-sup-mix-row{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;padding:5px 8px;border-radius:7px;cursor:pointer;border:0!important;background:transparent;box-shadow:none!important;transition:background-color .15s ease}
      [data-agy-supplier-menu] .agy-sup-mix-row:hover{background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent))}
      [data-agy-supplier-menu] .agy-sup-mix-copy{display:flex;flex-direction:column;min-width:0;flex:1;gap:1px;border:0!important;padding:0!important;margin:0!important;background:transparent!important;box-shadow:none!important;overflow:visible!important}
      [data-agy-supplier-menu] .agy-sup-mix-title{font-size:12.5px;line-height:17px;font-weight:500;color:var(--foreground,inherit);border:0!important;padding:0!important;background:transparent!important;box-shadow:none!important;white-space:normal}
      [data-agy-supplier-menu] .agy-sup-mix-note{font-size:11px;line-height:15px;color:var(--muted-foreground,#71717a);border:0!important;padding:0!important;background:transparent!important;box-shadow:none!important;white-space:normal;overflow:visible!important}
      [data-agy-supplier-menu] .agy-sup-switch{appearance:none!important;position:relative;flex:none;width:30px!important;height:17px!important;min-width:30px!important;padding:0!important;margin:0!important;border:0!important;border-radius:999px!important;background:color-mix(in srgb,var(--foreground,#888) 20%,transparent)!important;box-shadow:none!important;cursor:pointer;transition:background-color .18s ease}
      [data-agy-supplier-menu] .agy-sup-switch[aria-checked="true"]{background:#16a34a!important}
      [data-agy-supplier-menu] .agy-sup-switch-thumb{position:absolute!important;top:2px!important;left:2px!important;width:13px!important;height:13px!important;border:0!important;border-radius:50%!important;background:#fff!important;box-shadow:0 1px 2px rgba(0,0,0,.22)!important;pointer-events:none;transition:transform .18s cubic-bezier(.2,.8,.2,1)}
      [data-agy-supplier-menu] .agy-sup-switch[aria-checked="true"] .agy-sup-switch-thumb{transform:translateX(13px)!important}
      [data-agy-supplier-tools-row]{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 8px 2px}
      [data-agy-supplier-tools-row] > span{font-size:12px;line-height:17px;color:var(--foreground,inherit);font-weight:500;white-space:nowrap}
      [data-agy-supplier-tools-seg]{display:flex;gap:2px;padding:2px;border-radius:7px;background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent))}
      [data-agy-supplier-chat-tools]{appearance:none;border:0;background:transparent;color:var(--muted-foreground,#71717a);border-radius:5px;padding:3px 7px;font-size:11px;line-height:15px;cursor:pointer;white-space:nowrap;transition:color .15s ease,background-color .15s ease}
      [data-agy-supplier-chat-tools]:hover{color:var(--foreground,inherit)}
      [data-agy-supplier-chat-tools][data-active]{background:var(--card,var(--background,#fff));color:var(--foreground,inherit);font-weight:500;box-shadow:0 1px 2px rgba(0,0,0,.08)}
      .agy-supplier-tools{margin:0 0 4px;border:1px solid var(--border,rgba(128,128,128,.2));border-radius:8px;background:var(--secondary,rgba(128,128,128,.06));overflow:hidden}
      .agy-supplier-tools summary{cursor:pointer;list-style:none;padding:5px 9px;font-size:11px;line-height:16px;color:var(--muted-foreground,#71717a);display:flex;align-items:center;gap:6px;user-select:none}
      .agy-supplier-tools summary::-webkit-details-marker{display:none}
      .agy-supplier-tools summary::before{content:'▸';font-size:10px;transition:transform .12s;display:inline-block}
      .agy-supplier-tools[open] summary::before{transform:rotate(90deg)}
      .agy-supplier-tools-list{padding:4px 9px 7px;border-top:1px solid var(--border,rgba(128,128,128,.12));display:flex;flex-direction:column;gap:3px;font-size:11px;line-height:16px;color:var(--muted-foreground,#71717a)}
      .agy-supplier-tool-item{display:flex;align-items:center;gap:6px}
      .agy-supplier-tool-dot{width:6px;height:6px;border-radius:50%;flex:none;background:#d97706}
      .agy-supplier-tool-dot[data-status="ok"]{background:#16a34a}
      .agy-supplier-tool-dot[data-status="error"]{background:#dc2626}
      [data-agy-supplier-group]{padding:4px 8px 2px;font-size:11px;line-height:16px;font-weight:500;color:var(--muted-foreground,#71717a)}
      [data-agy-supplier-effort-row]{display:flex;flex-direction:column;gap:5px;padding:4px 8px 2px}
      [data-agy-supplier-effort-head]{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11px;line-height:16px;color:var(--muted-foreground,#71717a)}
      [data-agy-supplier-effort-head] span{font-size:12px;font-weight:500;color:var(--foreground,inherit)}
      [data-agy-supplier-effort-segment]{display:flex;gap:2px;padding:2px;border-radius:7px;background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent))}
      [data-agy-supplier-effort]{flex:1;appearance:none;border:0;background:transparent;color:var(--muted-foreground,#71717a);border-radius:5px;padding:3px 6px;font-size:11px;line-height:15px;cursor:pointer;text-align:center;transition:color .15s ease,background-color .15s ease}
      [data-agy-supplier-effort]:hover{color:var(--foreground,inherit)}
      [data-agy-supplier-effort][data-active]{background:var(--card,var(--background,#fff));color:var(--foreground,inherit);font-weight:500;box-shadow:0 1px 2px rgba(0,0,0,.08)}
      [data-agy-supplier-effort-note]{font-size:10.5px;line-height:15px;color:var(--muted-foreground,#71717a);opacity:.85}
      [data-agy-supplier-effort-badge]{font-size:10.5px;line-height:16px;padding:0 5px;border-radius:4px;background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 10%,transparent));color:var(--muted-foreground,#71717a);flex:none}
      [data-agy-supplier-suppress-native-check]{display:none!important}
      [data-agy-supplier-item]{appearance:none;border:0;background:transparent;color:inherit;text-align:left;width:100%;display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:7px;cursor:pointer;font-size:13px;line-height:18px;outline:none;transition:background-color .12s ease}
      [data-agy-supplier-item]:hover,[data-agy-supplier-item][data-active="true"]{background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent));color:var(--foreground,inherit)}
      [data-agy-supplier-item] .model{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      [data-agy-supplier-item] .tick{width:14px;flex:none;text-align:center;color:var(--foreground,inherit);font-size:12px;font-weight:600}
      [data-agy-supplier-menu] :is(button):focus-visible{outline:2px solid var(--ring,color-mix(in srgb,var(--foreground,#888) 45%,transparent));outline-offset:1px}
      [data-agy-supplier-empty]{padding:8px;font-size:12px;color:var(--muted-foreground,#71717a);line-height:18px}
      [data-agy-supplier-hide-empty="true"]{display:none!important}
      [data-agy-supplier-thread]{width:min(100%,768px);margin:0 auto;display:flex;flex-direction:column;gap:12px;padding:16px 0 24px;flex-shrink:0}
      .agy-supplier-turn{width:100%;display:flex;flex-direction:column;gap:10px;padding-top:20px;flex-shrink:0}
      .agy-supplier-user{display:flex;justify-content:flex-end}
      .agy-supplier-user>div{max-width:min(82%,760px);border-radius:14px;padding:9px 13px;background:var(--secondary,rgba(128,128,128,.14));white-space:pre-wrap;word-break:break-word;font-size:14px;line-height:21px;user-select:text}
      .agy-supplier-assistant{max-width:min(100%,900px);display:flex;flex-direction:column;gap:7px}
      .agy-supplier-meta{display:flex;align-items:center;gap:7px;font-size:11px;color:var(--muted-foreground,#71717a);line-height:18px;flex-wrap:wrap}
      .agy-supplier-meta b{color:var(--foreground,inherit);opacity:.75;font-size:11px}
      .agy-supplier-body{padding:2px 2px 0;font-size:14px;line-height:1.68;overflow-wrap:anywhere;user-select:text}
      .agy-supplier-body[data-error]{color:var(--error,#dc2626);white-space:pre-wrap}
      .agy-supplier-body p{margin:0 0 .55em}
      .agy-supplier-body p:last-child{margin-bottom:0}
      .agy-supplier-body h1,.agy-supplier-body h2,.agy-supplier-body h3,.agy-supplier-body h4,.agy-supplier-body h5,.agy-supplier-body h6{margin:.8em 0 .35em;font-weight:600;line-height:1.35}
      .agy-supplier-body h1{font-size:1.25em}.agy-supplier-body h2{font-size:1.15em}.agy-supplier-body h3,.agy-supplier-body h4{font-size:1.05em}.agy-supplier-body h5,.agy-supplier-body h6{font-size:1em;opacity:.9}
      .agy-supplier-body ul,.agy-supplier-body ol{margin:.35em 0 .65em;padding-left:1.35em}
      .agy-supplier-body li{margin:.18em 0}
      .agy-supplier-body hr{border:0;border-top:1px solid var(--border,rgba(128,128,128,.28));margin:.75em 0}
      .agy-supplier-body blockquote{margin:.45em 0;padding:.25em .75em;border-left:2px solid var(--border,rgba(128,128,128,.35));color:var(--muted-foreground,#71717a)}
      .agy-supplier-body table{border-collapse:collapse;margin:.55em 0;font-size:13px;width:auto;max-width:100%;display:block;overflow-x:auto}
      .agy-supplier-body th,.agy-supplier-body td{border:1px solid var(--border,rgba(128,128,128,.28));padding:5px 10px;text-align:left}
      .agy-supplier-body th{background:var(--secondary,rgba(128,128,128,.12));font-weight:600}
      .agy-supplier-body code{font-family:ui-monospace,Consolas,"SFMono-Regular",monospace;font-size:.9em;padding:.1em .3em;border-radius:3px;background:var(--secondary,rgba(128,128,128,.16))}
      .agy-supplier-codewrap{margin:.55em 0;border:1px solid var(--border,rgba(128,128,128,.22));border-radius:8px;overflow:hidden;background:var(--secondary,rgba(128,128,128,.1))}
      .agy-supplier-codehead{display:flex;justify-content:space-between;align-items:center;padding:4px 10px;font-size:11px;color:var(--muted-foreground,#71717a);border-bottom:1px solid var(--border,rgba(128,128,128,.16));background:var(--secondary,rgba(128,128,128,.08))}
      .agy-supplier-body pre{margin:0;padding:9px 11px;overflow:auto;white-space:pre}
      .agy-supplier-body pre code{padding:0;background:none;font-size:12px;line-height:18px}
      .agy-supplier-body a{color:var(--primary,#2563eb);text-decoration:underline}
      .agy-supplier-actions{display:flex;gap:8px;align-items:center;min-height:18px;flex-wrap:wrap}
      .agy-supplier-action{appearance:none;border:0;background:transparent;color:var(--muted-foreground,#71717a);cursor:pointer;font-size:11px;line-height:18px;border-radius:4px;padding:0 4px}
      .agy-supplier-action:hover{color:var(--foreground,inherit);background:var(--secondary,rgba(128,128,128,.12))}
      .agy-supplier-action[disabled]{opacity:.55;cursor:default}
      .agy-supplier-thinking{margin:0 0 4px;border:1px solid var(--border,rgba(128,128,128,.22));border-radius:8px;background:color-mix(in srgb,var(--secondary,rgba(128,128,128,.1)) 55%,transparent);overflow:hidden}
      .agy-supplier-thinking summary{cursor:pointer;list-style:none;padding:6px 9px;font-size:11px;line-height:16px;color:var(--muted-foreground,#71717a);display:flex;align-items:center;justify-content:space-between;gap:6px;user-select:none}
      .agy-supplier-thinking summary::-webkit-details-marker{display:none}
      .agy-supplier-thinking-label{display:flex;align-items:center;gap:6px}
      .agy-supplier-thinking-label::before{content:'▸';font-size:10px;transition:transform .12s;display:inline-block}
      .agy-supplier-thinking[open] .agy-supplier-thinking-label::before{transform:rotate(90deg)}
      .agy-supplier-thinking .trace{max-height:260px;overflow:auto;padding:6px 9px 8px;font-size:12px;line-height:18px;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--muted-foreground,#71717a);border-top:1px solid var(--border,rgba(128,128,128,.14))}
      .agy-supplier-effort-note{font-size:10px;color:var(--muted-foreground,#71717a);opacity:.85}
      .agy-supplier-caret{display:inline-block;width:6px;height:14px;margin-left:2px;vertical-align:-2px;background:currentColor;animation:agySupplierBlink 1s steps(2,end) infinite;opacity:.5}
      [data-agy-supplier-status]{position:fixed;left:50%;bottom:152px;transform:translateX(-50%);z-index:80;max-width:min(540px,90vw);padding:9px 12px;border-radius:10px;border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 18%,transparent));background:var(--card,var(--popover,#fff));color:var(--foreground,#18181b);font-size:12px;line-height:18px;box-shadow:0 8px 24px rgba(0,0,0,.14);display:flex;align-items:center;gap:8px}
      [data-agy-supplier-status]::before{content:'';width:7px;height:7px;border-radius:50%;background:#16a34a;flex:none}
      [data-agy-supplier-status][data-error]::before{background:#dc2626}
      .agy-supplier-status-text{flex:1;min-width:0}
      .agy-supplier-status-close{appearance:none;border:0;background:transparent;color:var(--muted-foreground,#71717a);cursor:pointer;font-size:14px;line-height:1;padding:0 2px;flex:none}
      .agy-supplier-status-close:hover{color:var(--foreground,inherit)}
      @keyframes agySupplierBlink{50%{opacity:0}}
      @media (prefers-reduced-motion: reduce){
        [data-agy-supplier-menu] .agy-sup-mix-row,[data-agy-supplier-menu] .agy-sup-switch,[data-agy-supplier-menu] .agy-sup-switch-thumb,[data-agy-supplier-chat-tools],[data-agy-supplier-effort],[data-agy-supplier-item],.agy-supplier-tools summary::before,.agy-supplier-thinking-label::before,.agy-supplier-caret{transition:none!important;animation:none!important}
      }
    `
    document.head.appendChild(style)
  }

  function restoreTriggerAttributes(trigger) {
    if (!trigger) return
    if (trigger.hasAttribute('data-agy-orig-aria-saved')) {
      const origAria = trigger.getAttribute('data-agy-orig-aria-label')
      if (origAria === null) trigger.removeAttribute('aria-label')
      else trigger.setAttribute('aria-label', origAria)
      trigger.removeAttribute('data-agy-orig-aria-label')
      trigger.removeAttribute('data-agy-orig-aria-saved')
    }
    if (trigger.hasAttribute('data-agy-orig-title-saved')) {
      const origTitle = trigger.getAttribute('data-agy-orig-title')
      if (origTitle === null) trigger.removeAttribute('title')
      else trigger.setAttribute('title', origTitle)
      trigger.removeAttribute('data-agy-orig-title')
      trigger.removeAttribute('data-agy-orig-title-saved')
    }
  }

  function applyTrigger() {
    const trigger = findTrigger()
    if (!trigger) return
    const selected = state.selected
    const mixOn = Boolean(state.mixConfig?.blindReviewMix || state.mixConfig?.swarmMix)
    let label = trigger.querySelector(':scope > .agy-supplier-selected-label')
    if (!selected) {
      trigger.removeAttribute('data-agy-supplier-active')
      label?.remove()
      restoreTriggerAttributes(trigger)
      if (mixOn) trigger.setAttribute('data-agy-supplier-mix-on', 'true')
      else trigger.removeAttribute('data-agy-supplier-mix-on')
      return
    }
    trigger.removeAttribute('data-agy-supplier-mix-on')
    if (!trigger.hasAttribute('data-agy-orig-aria-saved')) {
      trigger.setAttribute('data-agy-orig-aria-saved', '1')
      const curAria = trigger.getAttribute('aria-label')
      if (curAria !== null) trigger.setAttribute('data-agy-orig-aria-label', curAria)
    }
    if (!trigger.hasAttribute('data-agy-orig-title-saved')) {
      trigger.setAttribute('data-agy-orig-title-saved', '1')
      const curTitle = trigger.getAttribute('title')
      if (curTitle !== null) trigger.setAttribute('data-agy-orig-title', curTitle)
    }
    trigger.setAttribute('data-agy-supplier-active', 'true')
    if (!label) {
      label = document.createElement('span')
      label.className = 'agy-supplier-selected-label'
      label.setAttribute('data-agy-ext-root', 'true')
      label.setAttribute('translate', 'no')
      label.append(document.createElement('b'), document.createElement('span'))
      trigger.appendChild(label)
    }
    const labelText = selected.label + (state.reasoning ? ` · ${effortLabel(state.reasoning)}` : '')
    const labelSpan = label.querySelector('span')
    labelSpan.textContent = ''
    labelSpan.setAttribute('data-agy-label', labelText)
    trigger.setAttribute('aria-label', t("Select model, current: {0}{1}", selected.label, state.reasoning ? t(", reasoning {0}", effortLabel(state.reasoning)) : ''))
    trigger.setAttribute('title', t("供应商模型：{0} · 推理强度：{1}", selected.label, effortLabel(state.reasoning)))
  }

  function syncNativeModelMarks() {
    const panel = document.querySelector('[data-testid="model-selector-panel"]')
    if (!panel) return
    for (const row of panel.querySelectorAll('[role="menuitem"]:not([data-agy-supplier-item]), [role="menuitemradio"]:not([data-agy-supplier-item])')) {
      const check = row.querySelector('svg path[d^="M382-339.38"]')?.closest('span')
        || (row.getAttribute('aria-checked') === 'true' ? row.querySelector('svg')?.closest('span') : null)
      if (!check) continue
      if (state.selected) check.setAttribute('data-agy-supplier-suppress-native-check', '')
      else check.removeAttribute('data-agy-supplier-suppress-native-check')
    }
  }

  function refreshMenu(force = false) {
    const panel = document.querySelector('[data-testid="model-selector-panel"]')
    if (!panel) return
    const scroll = panel.querySelector('.flex.flex-col.flex-grow.min-h-0') || panel
    let section = panel.querySelector('[data-agy-supplier-menu]')
    const activeEffort = state.selected ? (state.reasoning || '') : (state.pendingReasoning ?? '')
    const signature = JSON.stringify([state.catalog, state.selected?.ref || '', activeEffort, state.pendingReasoning, state.mixConfig])
    if (section && !force && section.getAttribute('data-signature') === signature) return
    if (!section) {
      section = document.createElement('div')
      section.setAttribute('data-agy-supplier-menu', '')
      section.setAttribute('data-agy-ext-root', 'true')
      section.setAttribute('translate', 'no')
      scroll.appendChild(section)
    }
    section.setAttribute('data-signature', signature)
    section.replaceChildren()
    const heading = document.createElement('div')
    heading.setAttribute('data-agy-supplier-heading', '')
    const title = document.createElement('span')
    title.textContent = t("供应商模型")
    const count = document.createElement('small')
    count.textContent = t("{0} 个", allModels().length)
    heading.append(title, count)
    section.appendChild(heading)

    const mixBox = document.createElement('div')
    mixBox.setAttribute('data-agy-supplier-mix-box', '')
    const mixItems = [
      { key: 'blindReviewMix', title: t("多模型并发盲评混合第三方"), note: t("复杂方案/评审由主力模型自动并发盲评") },
      { key: 'swarmMix', title: t("蜂群模式混合启用第三方"), note: t("蜂群/多智能体由主力模型自主混合分工") },
    ]
    for (const item of mixItems) {
      const checked = Boolean(state.mixConfig?.[item.key])
      const row = document.createElement('div')
      row.className = 'agy-sup-mix-row'
      row.setAttribute('data-agy-supplier-mix-row', item.key)
      const copy = document.createElement('div')
      copy.className = 'agy-sup-mix-copy'
      const t = document.createElement('div')
      t.className = 'agy-sup-mix-title'
      t.textContent = item.title
      const n = document.createElement('div')
      n.className = 'agy-sup-mix-note'
      n.textContent = item.note
      copy.append(t, n)
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'agy-sup-switch'
      btn.setAttribute('role', 'switch')
      btn.setAttribute('aria-checked', checked ? 'true' : 'false')
      btn.setAttribute('aria-label', item.title)
      btn.setAttribute('data-agy-supplier-mix-toggle', item.key)
      const thumb = document.createElement('span')
      thumb.className = 'agy-sup-switch-thumb'
      thumb.setAttribute('aria-hidden', 'true')
      btn.appendChild(thumb)
      row.append(copy, btn)
      mixBox.appendChild(row)
    }
    const toolsRow = document.createElement('div')
    toolsRow.setAttribute('data-agy-supplier-tools-row', '')
    const toolsLabel = document.createElement('span')
    toolsLabel.textContent = t("直连工具")
    const toolsSeg = document.createElement('div')
    toolsSeg.setAttribute('data-agy-supplier-tools-seg', '')
    const curToolsMode = state.mixConfig?.chatToolsMode || 'web_readonly'
    for (const opt of CHAT_TOOLS) {
      const tb = document.createElement('button')
      tb.type = 'button'
      tb.setAttribute('data-agy-supplier-chat-tools', opt.value)
      if (curToolsMode === opt.value) tb.setAttribute('data-active', 'true')
      tb.textContent = opt.label
      toolsSeg.appendChild(tb)
    }
    toolsRow.append(toolsLabel, toolsSeg)
    mixBox.appendChild(toolsRow)

    const effortRow = document.createElement('div')
    effortRow.setAttribute('data-agy-supplier-effort-row', '')
    const effortHead = document.createElement('div')
    effortHead.setAttribute('data-agy-supplier-effort-head', '')
    const effortTitle = document.createElement('span')
    effortTitle.textContent = t("推理强度")
    const effortCurrent = document.createElement('em')
    effortCurrent.textContent = state.selected
      ? t("当前：{0}", effortLabel(state.reasoning))
      : (state.pendingReasoning !== null ? t("预选：{0}", effortLabel(state.pendingReasoning)) : t("可选好后直接点模型"))
    effortCurrent.style.fontStyle = 'normal'
    effortHead.append(effortTitle, effortCurrent)
    effortRow.appendChild(effortHead)
    const segment = document.createElement('div')
    segment.setAttribute('data-agy-supplier-effort-segment', '')
    for (const option of EFFORTS) {
      const button = document.createElement('button')
      button.type = 'button'
      button.setAttribute('data-agy-supplier-effort', option.value)
      if (activeEffort === option.value) button.setAttribute('data-active', 'true')
      button.textContent = option.label
      if (option.hint) button.title = option.hint
      segment.appendChild(button)
    }
    const note = document.createElement('div')
    note.setAttribute('data-agy-supplier-effort-note', '')
    note.textContent = t("按供应商协议映射；供应商不支持时可能忽略或报错。")
    effortRow.append(segment, note)
    mixBox.appendChild(effortRow)
    section.appendChild(mixBox)

    if (!state.catalog.length) {
      const empty = document.createElement('div')
      empty.setAttribute('data-agy-supplier-empty', '')
      empty.textContent = t("未读取到供应商。请先在 Powertools → 高级功能中添加供应商和模型，或编辑 ~/.gemini/antigravity/plugin_data/agy-supplier-models/config.json。")
      section.appendChild(empty)
      return
    }

    for (const provider of state.catalog) {
      if (!provider.models?.length) continue
      const group = document.createElement('div')
      group.setAttribute('data-agy-supplier-group', '')
      group.textContent = provider.name
      section.appendChild(group)
      for (const model of provider.models) {
        const isActive = state.selected?.ref === model.ref
        const button = document.createElement('button')
        button.type = 'button'
        button.setAttribute('role', 'menuitem')
        button.setAttribute('data-agy-supplier-item', '')
        button.setAttribute('data-ref', model.ref)
        if (isActive) button.setAttribute('data-active', 'true')
        const text = document.createElement('span')
        text.className = 'model'
        text.textContent = model.model
        text.title = model.label
        button.appendChild(text)
        if (isActive) {
          const badge = document.createElement('span')
          badge.setAttribute('data-agy-supplier-effort-badge', '')
          badge.textContent = effortLabel(state.reasoning)
          button.appendChild(badge)
        }
        const tick = document.createElement('span')
        tick.className = 'tick'
        tick.setAttribute('aria-hidden', 'true')
        tick.textContent = isActive ? '✓' : ''
        button.appendChild(tick)
        section.appendChild(button)
      }
    }
  }

  function closeMenu() {
    const trigger = findTrigger()
    if (trigger?.getAttribute('aria-expanded') === 'true') {
      trigger.click()
      return
    }
    const panel = document.querySelector('[data-testid="model-selector-panel"]')
    if (panel) {
      panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: false }))
    }
  }

  function selectFromMenu(ref) {
    const model = modelByRef(ref)
    if (!model) return
    saveSelection(model)
    closeMenu()
  }

  function ensureBindings() {
    const bridge = globalThis.__agySupplierBridge
    if (typeof bridge === 'function') state.bridgeReady = true
    return state.bridgeReady
  }

  function escapeHtml(text) {
    return String(text || '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;')
  }

  function inlineMarkdown(text) {
    const placeholders = []
    const hold = html => {
      const token = `\x00AGY${placeholders.length}\x00`
      placeholders.push(html)
      return token
    }
    let work = String(text || '')
    work = work.replace(/(`+)([^`\n]+?)\1/g, (_, _ticks, code) => hold(`<code>${escapeHtml(code)}</code>`))
    work = work.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, label, url) => {
      const safeLabel = escapeHtml(label)
        .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
        .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
      return hold(`<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${safeLabel}</a>`)
    })
    work = escapeHtml(work)
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
      .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
    return work.replace(/\x00AGY(\d+)\x00/g, (_, idx) => placeholders[Number(idx)] || '')
  }

  function renderCodeBlock(codeLines, lang) {
    const cleanLang = String(lang || '').trim()
    const codeText = codeLines.join('\n')
    return `<div class="agy-supplier-codewrap"><div class="agy-supplier-codehead"><span>${cleanLang ? escapeHtml(cleanLang) : escapeHtml(t("code"))}</span><button type="button" class="agy-supplier-action" data-agy-supplier-copy-code>${escapeHtml(t("复制代码"))}</button></div><pre${cleanLang ? ` data-lang="${escapeHtml(cleanLang)}"` : ''}><code>${escapeHtml(codeText)}</code></pre></div>`
  }

  function splitTableCells(line) {
    const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
    return trimmed.split('|').map(cell => cell.trim())
  }

  function isTableSeparator(line) {
    return /^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(line)
  }

  function renderMarkdown(source) {
    const lines = String(source || '').replace(/\r\n?/g, '\n').split('\n')
    const html = []
    let paragraph = []
    let quoteLines = []
    let list = ''
    let inCode = false
    let fenceMarker = ''
    let codeLang = ''
    let code = []

    const flushParagraph = () => {
      if (!paragraph.length) return
      html.push(`<p>${paragraph.map(inlineMarkdown).join('<br>')}</p>`)
      paragraph = []
    }
    const flushQuote = () => {
      if (!quoteLines.length) return
      html.push(`<blockquote>${quoteLines.map(inlineMarkdown).join('<br>')}</blockquote>`)
      quoteLines = []
    }
    const closeList = () => {
      if (!list) return
      html.push(`</${list}>`)
      list = ''
    }
    const flushCode = () => {
      if (!inCode && !code.length) return
      html.push(renderCodeBlock(code, codeLang))
      code = []
      codeLang = ''
      fenceMarker = ''
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (inCode) {
        const closeRe = new RegExp(`^\\s*${fenceMarker[0]}{${fenceMarker.length},}\\s*$`)
        if (closeRe.test(line)) {
          inCode = false
          flushCode()
        } else {
          code.push(line)
        }
        continue
      }
      const fence = line.match(/^\s*(```+|~~~+)(.*)$/)
      if (fence) {
        flushParagraph()
        flushQuote()
        closeList()
        inCode = true
        fenceMarker = fence[1]
        codeLang = fence[2].trim()
        continue
      }
      if (!line.trim()) {
        flushParagraph()
        flushQuote()
        closeList()
        continue
      }
      if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        flushParagraph()
        flushQuote()
        closeList()
        html.push('<hr>')
        continue
      }
      const heading = line.match(/^(#{1,6})\s+(.+)$/)
      if (heading) {
        flushParagraph()
        flushQuote()
        closeList()
        const level = heading[1].length
        html.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`)
        continue
      }
      const quote = line.match(/^>\s?(.*)$/)
      if (quote) {
        flushParagraph()
        closeList()
        quoteLines.push(quote[1])
        continue
      }
      flushQuote()

      if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        flushParagraph()
        closeList()
        const headers = splitTableCells(line)
        i += 1
        const rows = []
        while (i + 1 < lines.length && lines[i + 1].includes('|') && lines[i + 1].trim()) {
          i += 1
          rows.push(splitTableCells(lines[i]))
        }
        const th = headers.map(h => `<th>${inlineMarkdown(h)}</th>`).join('')
        const tb = rows.map(r => `<tr>${headers.map((_, idx) => `<td>${inlineMarkdown(r[idx] || '')}</td>`).join('')}</tr>`).join('')
        html.push(`<table><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table>`)
        continue
      }

      const bullet = line.match(/^\s*[-*+]\s+(.+)$/)
      if (bullet) {
        flushParagraph()
        if (list !== 'ul') { closeList(); html.push('<ul>'); list = 'ul' }
        html.push(`<li>${inlineMarkdown(bullet[1])}</li>`)
        continue
      }
      const ordered = line.match(/^\s*\d+\.\s+(.+)$/)
      if (ordered) {
        flushParagraph()
        if (list !== 'ol') { closeList(); html.push('<ol>'); list = 'ol' }
        html.push(`<li>${inlineMarkdown(ordered[1])}</li>`)
        continue
      }
      closeList()
      paragraph.push(line)
    }
    if (inCode) flushCode()
    flushQuote()
    flushParagraph()
    closeList()
    return html.join('')
  }

  function isInsideSupplierOrComposer(node) {
    return Boolean(node?.closest?.('.agy-supplier-turn, [data-agy-supplier-thread], [data-testid="agent-input-box"]'))
  }

  function restoreEmptyPlaceholder(root) {
    if (!root) return
    root.querySelectorAll('[data-agy-supplier-hide-empty]').forEach(el => {
      el.removeAttribute('data-agy-supplier-hide-empty')
    })
  }

  function findThread() {
    const view = document.querySelector('[data-testid="conversation-view"]')
    if (!view) return null
    const lastUser = [...view.querySelectorAll('[data-testid="user-input-step"]')].at(-1)
    for (let node = lastUser?.parentElement; node && node !== view; node = node.parentElement) {
      const cls = String(node.className || '')
      if (cls.includes('gap-y-3') && node.querySelectorAll('[data-turn-content]').length) {
        restoreEmptyPlaceholder(view)
        return node
      }
    }
    const viewport = view.querySelector('[data-testid="autoscroll-viewport"]') || view.querySelector('.h-full.overflow-y-auto')
    const searchRoot = viewport || view
    const thread = [...searchRoot.querySelectorAll('.relative.flex.flex-col.gap-y-3, .flex.flex-col.gap-y-3')]
      .find(node => !isInsideSupplierOrComposer(node))
    if (thread) {
      restoreEmptyPlaceholder(view)
      return thread
    }
    if (!viewport) return null
    const col = viewport.querySelector('.mx-auto.w-full')
    const host = col || viewport
    let supThread = host.querySelector(':scope > [data-agy-supplier-thread]')
    if (!supThread) {
      supThread = document.createElement('div')
      supThread.setAttribute('data-agy-supplier-thread', '')
      supThread.setAttribute('data-agy-ext-root', 'true')
      supThread.setAttribute('translate', 'no')
      host.prepend(supThread)
    }
    return supThread
  }

  function getScrollContainers() {
    const containers = []
    const view = document.querySelector('[data-testid="conversation-view"]')
    const viewport = view?.querySelector('[data-testid="autoscroll-viewport"]') || view?.querySelector('.h-full.overflow-y-auto')
    if (viewport) containers.push(viewport)
    const thread = findThread()
    for (let node = thread?.parentElement; node && node !== view?.parentElement; node = node.parentElement) {
      if (containers.includes(node)) continue
      const overflow = typeof getComputedStyle === 'function' ? getComputedStyle(node).overflowY : 'auto'
      if (overflow === 'auto' || overflow === 'scroll') containers.push(node)
    }
    if (view && !containers.includes(view)) containers.push(view)
    return containers
  }

  function isNearBottom(threshold = 120) {
    const containers = getScrollContainers()
    if (!containers.length) return true
    for (const c of containers) {
      const clientH = c.clientHeight || 0
      if (!clientH || !c.scrollHeight) continue
      if (c.scrollHeight - c.scrollTop - clientH <= threshold) return true
    }
    return false
  }

  function scrollConversationToBottom() {
    for (const c of getScrollContainers()) {
      c.scrollTop = c.scrollHeight
    }
  }

  function renderTurn(turn, { live = false, convId = conversationId() } = {}) {
    const section = document.createElement('section')
    section.className = 'agy-supplier-turn'
    section.setAttribute('data-agy-supplier-turn', turn.id)
    section.setAttribute('data-agy-supplier-conversation', convId)
    section.setAttribute('data-agy-ext-root', 'true')
    section.setAttribute('translate', 'no')
    if (turn.pending) section.setAttribute('data-agy-supplier-pending', 'true')
    const user = document.createElement('div')
    user.className = 'agy-supplier-user'
    const bubble = document.createElement('div')
    bubble.textContent = turn.prompt
    user.appendChild(bubble)
    const assistant = document.createElement('div')
    assistant.className = 'agy-supplier-assistant'
    const meta = document.createElement('div')
    meta.className = 'agy-supplier-meta'
    const mark = document.createElement('b')
    mark.textContent = '◆'
    const name = document.createElement('span')
    name.textContent = turn.label
    const tag = document.createElement('span')
    tag.textContent = t("· 供应商直连")
    const time = document.createElement('span')
    time.textContent = new Date(turn.at || Date.now()).toLocaleTimeString(locale === 'vi' ? 'vi-VN' : locale, { hour: '2-digit', minute: '2-digit' })
    meta.append(mark, name, tag, time)
    if (turn.effort) {
      const effort = document.createElement('span')
      effort.textContent = t("· 推理：{0}", effortLabel(turn.effort))
      meta.appendChild(effort)
      if (!turn.pending && !turn.trace && !turn.error && !turn.stopped) {
        const missing = document.createElement('span')
        missing.className = 'agy-supplier-effort-note'
        missing.textContent = t("· 未返回可见思考流")
        meta.appendChild(missing)
      }
    }
    if (turn.stopped) {
      const stopped = document.createElement('span')
      stopped.className = 'agy-supplier-effort-note'
      stopped.textContent = t("· 已停止")
      meta.appendChild(stopped)
    }
    let details = null
    if (turn.trace && String(turn.trace).trim()) {
      details = document.createElement('details')
      details.className = 'agy-supplier-thinking'
      const summary = document.createElement('summary')
      const sLabel = document.createElement('span')
      sLabel.className = 'agy-supplier-thinking-label'
      sLabel.textContent = t("思考过程 · {0} 字", String(turn.trace).length)
      const copyTrace = document.createElement('button')
      copyTrace.type = 'button'
      copyTrace.className = 'agy-supplier-action'
      copyTrace.setAttribute('data-agy-supplier-copy-trace', turn.id)
      copyTrace.textContent = t("复制思考")
      summary.append(sLabel, copyTrace)
      const trace = document.createElement('div')
      trace.className = 'trace'
      trace.textContent = turn.trace
      details.append(summary, trace)
    }
    let toolsEl = null
    if (Array.isArray(turn.tools) && turn.tools.length) {
      toolsEl = document.createElement('details')
      toolsEl.className = 'agy-supplier-tools'
      const tSum = document.createElement('summary')
      const running = turn.tools.find(t => t.status === 'running')
      const names = [...new Set(turn.tools.map(t => t.name))].slice(0, 4).join(', ')
      tSum.textContent = running
        ? t("正在调用 {0}… ({1})", running.name, turn.tools.length)
        : t("工具调用 · {0} 次 ({1})", turn.tools.length, names)
      const tList = document.createElement('div')
      tList.className = 'agy-supplier-tools-list'
      for (const item of turn.tools) {
        const row = document.createElement('div')
        row.className = 'agy-supplier-tool-item'
        const dot = document.createElement('span')
        dot.className = 'agy-supplier-tool-dot'
        dot.setAttribute('data-status', item.status || 'running')
        const txt = document.createElement('span')
        const argHint = item.args?.query || item.args?.url || item.args?.path || item.args?.pattern || item.args?.command || ''
        txt.textContent = `${item.name}${argHint ? `(${String(argHint).slice(0, 50)})` : ''}${item.summary ? ` → ${diagnostic(item.summary)}` : ''}`
        row.append(dot, txt)
        tList.appendChild(row)
      }
      toolsEl.append(tSum, tList)
    }
    const body = document.createElement('div')
    body.className = 'agy-supplier-body'
    const runningTool = Array.isArray(turn.tools) ? turn.tools.find(t => t.status === 'running') : null
    if (turn.error) {
      body.setAttribute('data-error', '')
      body.textContent = diagnostic(turn.error)
    } else if (turn.answer) {
      body.innerHTML = renderMarkdown(turn.answer)
    } else if (turn.pending && runningTool) {
      body.textContent = t("正在执行 {0}…", runningTool.name)
    } else if (turn.pending && turn.trace) {
      body.textContent = t("正在思考…")
    } else {
      body.textContent = turn.pending ? t("正在连接供应商…") : (turn.stopped ? t("已停止生成") : '')
    }
    if (turn.pending && !turn.error) {
      const caret = document.createElement('span')
      caret.className = 'agy-supplier-caret'
      body.appendChild(caret)
    }
    const actions = document.createElement('div')
    actions.className = 'agy-supplier-actions'
    if (turn.pending) {
      const stop = document.createElement('button')
      stop.type = 'button'
      stop.className = 'agy-supplier-action'
      stop.setAttribute('data-agy-supplier-stop', turn.id)
      stop.textContent = t("停止")
      actions.appendChild(stop)
    } else {
      if (turn.answer) {
        const copy = document.createElement('button')
        copy.type = 'button'
        copy.className = 'agy-supplier-action'
        copy.setAttribute('data-agy-supplier-copy', turn.id)
        copy.textContent = t("复制")
        actions.appendChild(copy)
      }
      const retry = document.createElement('button')
      retry.type = 'button'
      retry.className = 'agy-supplier-action'
      retry.setAttribute('data-agy-supplier-retry', turn.id)
      retry.textContent = t("重试")
      const del = document.createElement('button')
      del.type = 'button'
      del.className = 'agy-supplier-action'
      del.setAttribute('data-agy-supplier-delete', turn.id)
      del.textContent = t("删除")
      actions.append(retry, del)
    }
    assistant.append(meta, ...(details ? [details] : []), ...(toolsEl ? [toolsEl] : []), body, actions)
    section.append(user, assistant)
    if (live) {
      const thread = findThread()
      if (thread) {
        thread.appendChild(section)
        scrollConversationToBottom()
      }
    }
    return section
  }

  function reconcileStalePending(convId = conversationId()) {
    const key = historyKeyFor(convId)
    const history = readHistory(key)
    let changed = false
    for (const turn of history) {
      if (turn.pending && !state.pending.has(turn.id)) {
        turn.pending = false
        if (!turn.error && !turn.stopped) {
          turn.error = "连接已中断或页面已刷新，请求未完成"
        }
        changed = true
      }
    }
    if (changed) writeHistory(history, key)
  }

  function syncConversationChange() {
    const current = conversationId()
    if (current === state.lastConversationId) return false
    state.lastConversationId = current
    state.pendingReasoning = null
    clearLandingStatus()
    state.selected = loadSelection(current)
    state.reasoning = loadReasoning(state.selected?.ref)
    reconcileStalePending(current)
    applyTrigger()
    refreshMenu(true)
    syncNativeModelMarks()
    syncTurns()
    return true
  }

  function syncTurns() {
    const view = document.querySelector('[data-testid="conversation-view"]')
    if (!view) return
    const current = conversationId()
    for (const el of document.querySelectorAll('[data-agy-supplier-turn]')) {
      if (el.getAttribute('data-agy-supplier-conversation') !== current) el.remove()
    }
    const history = readHistory(historyKeyFor(current))
    if (!history.length) {
      restoreEmptyPlaceholder(view)
      view.querySelectorAll('[data-agy-supplier-thread]').forEach(el => { if (!el.children.length) el.remove() })
      applyTrigger()
      return
    }
    const thread = findThread()
    if (!thread) return
    if (thread.hasAttribute('data-agy-supplier-thread')) {
      const viewport = view.querySelector('[data-testid="autoscroll-viewport"]') || view.querySelector('.h-full.overflow-y-auto')
      for (const container of new Set([thread.parentElement, viewport].filter(Boolean))) {
        for (const sib of [...container.children]) {
          if (sib === thread || sib.contains?.(thread)) continue
          if (!sib.querySelector?.('[data-testid="user-input-step"], [data-testid="agent-response"], [data-turn-content], [data-agy-supplier-turn]')) {
            sib.setAttribute('data-agy-supplier-hide-empty', 'true')
          }
        }
      }
    } else {
      view.querySelectorAll('[data-agy-supplier-thread]').forEach(el => { if (el !== thread && !el.children.length) el.remove() })
    }
    let changed = false
    for (const stored of history) {
      const liveEntry = state.liveTurns.get(stored.id)
      const turn = liveEntry && liveEntry.convId === current ? liveEntry.turn : stored
      let node = document.querySelector(`[data-agy-supplier-turn="${safeEscape(turn.id)}"][data-agy-supplier-conversation="${safeEscape(current)}"]`)
      if (!node) {
        node = renderTurn(turn, { convId: current })
        thread.appendChild(node)
        changed = true
      } else if (node.parentElement !== thread) {
        thread.appendChild(node)
        changed = true
      }
    }
    if (changed) scrollConversationToBottom()
    applyTrigger()
  }

  const EMPTY_LEXICAL_STATE = '{"root":{"children":[{"children":[],"direction":null,"format":"","indent":0,"type":"paragraph","version":1}],"direction":null,"format":"","indent":0,"type":"root","version":1}}'

  function clearLexicalEditor(editor) {
    const context = fiberValue(editor, v => typeof v?.getLexicalEditor === 'function')
      || fiberValue(findComposer(), v => typeof v?.getLexicalEditor === 'function')
    const lex = editor.__lexicalEditor || context?.getLexicalEditor()
    if (typeof lex?.parseEditorState === 'function' && typeof lex.setEditorState === 'function') {
      lex.setEditorState(lex.parseEditorState(EMPTY_LEXICAL_STATE))
      return true
    }
    if (typeof lex?.update !== 'function') return false
    let cleared = false
    lex.update(() => {
      const state = lex._pendingEditorState || lex.getEditorState?.()
      const root = state?._nodeMap?.get?.('root')
      if (typeof root?.clear !== 'function') return
      root.clear()
      root.select?.(0, 0)
      cleared = true
    }, { discrete: true })
    return cleared
  }

  function clearEditor(editor) {
    try {
      if (clearLexicalEditor(editor)) return
      editor.focus?.()
      if (typeof document.execCommand === 'function') {
        document.execCommand('selectAll', false)
        document.execCommand('delete', false)
      }
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }))
      if ((editor.innerText || '').trim()) editor.textContent = ''
    } catch {
      editor.textContent = ''
    }
  }

  async function collectContext(prompt) {
    const native = await nativeDialogMessages()
    const validTurns = readHistory()
      .filter(t => !t.pending && !t.error && String(t.answer || '').trim())
      .slice(-20)

    const buckets = new Map()
    const tailTurns = []
    for (const turn of validTurns) {
      if (typeof turn.nativeCountAtSend === 'number' && turn.nativeCountAtSend >= 0 && turn.nativeCountAtSend <= native.length) {
        const idx = turn.nativeCountAtSend
        if (!buckets.has(idx)) buckets.set(idx, [])
        buckets.get(idx).push(turn)
      } else {
        tailTurns.push(turn)
      }
    }

    const interleaved = []
    for (let i = 0; i <= native.length; i++) {
      if (buckets.has(i)) {
        for (const t of buckets.get(i)) {
          interleaved.push({ role: 'user', content: t.prompt })
          interleaved.push({ role: 'assistant', content: t.answer })
        }
      }
      if (i < native.length) interleaved.push(native[i])
    }
    for (const t of tailTurns) {
      interleaved.push({ role: 'user', content: t.prompt })
      interleaved.push({ role: 'assistant', content: t.answer })
    }
    interleaved.push({ role: 'user', content: prompt })

    const budget = 120000
    let total = 0
    const trimmed = []
    for (let i = interleaved.length - 1; i >= 0; i--) {
      const message = interleaved[i]
      const content = String(message.content || '').trim()
      if (!content) continue
      const remaining = budget - total
      if (remaining <= 0) break
      trimmed.unshift({
        role: message.role === 'assistant' ? 'assistant' : 'user',
        content: content.length > remaining ? content.slice(-remaining) : content,
      })
      total += Math.min(content.length, remaining)
    }
    while (trimmed.length > 1 && trimmed[0].role === 'assistant') {
      trimmed.shift()
    }
    const merged = []
    for (const msg of trimmed) {
      const prev = merged[merged.length - 1]
      if (prev && prev.role === msg.role) prev.content = `${prev.content}\n\n${msg.content}`
      else merged.push({ ...msg })
    }
    return merged
  }

  function flushLiveTurn(requestId) {
    const live = state.liveTurns.get(requestId)
    if (!live) return
    const key = historyKeyFor(live.convId)
    const history = readHistory(key)
    const idx = history.findIndex(t => t.id === requestId)
    if (idx >= 0) {
      history[idx] = { ...history[idx], ...live.turn }
      writeHistory(history, key)
    }
    live.lastWrite = Date.now()
  }

  function clearRequestTimers(requestId) {
    const st = state.stopTimers.get(requestId)
    if (st) { clearTimeout(st); state.stopTimers.delete(requestId) }
    const wd = state.watchdogs.get(requestId)
    if (wd) { clearTimeout(wd); state.watchdogs.delete(requestId) }
  }

  function touchWatchdog(requestId, convId) {
    const existing = state.watchdogs.get(requestId)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      state.watchdogs.delete(requestId)
      if (!state.pending.has(requestId)) return
      hostApi.error(requestId, "供应商响应长时间无活动，已自动中止", convId)
    }, 190_000)
    timer.unref?.()
    state.watchdogs.set(requestId, timer)
  }

  function updateTurn(id, patch, convId) {
    const targetConvId = convId || state.requestConversations.get(id) || conversationId()
    const key = historyKeyFor(targetConvId)
    const history = readHistory(key)
    const turn = history.find(t => t.id === id)
    if (!turn) return
    const live = state.liveTurns.get(id)
    if (live && live.convId === targetConvId) {
      if (live?.turn?.trace && !('trace' in patch)) turn.trace = live.turn.trace
      if (live?.turn?.answer && !('answer' in patch)) turn.answer = live.turn.answer
      if (Array.isArray(live?.turn?.tools) && !('tools' in patch)) turn.tools = live.turn.tools
    }
    Object.assign(turn, patch)
    writeHistory(history, key)

    if (targetConvId !== conversationId()) return
    const el = document.querySelector(`[data-agy-supplier-turn="${safeEscape(id)}"]`)
    const wasNearBottom = isNearBottom()
    if (el) {
      const oldDetails = el.querySelector('.agy-supplier-thinking')
      const wasOpen = Boolean(oldDetails && (oldDetails.open || oldDetails.hasAttribute('open')))
      const oldTraceScroll = oldDetails?.querySelector('.trace')?.scrollTop || 0
      const oldTools = el.querySelector('.agy-supplier-tools')
      const wasToolsOpen = Boolean(oldTools && (oldTools.open || oldTools.hasAttribute('open')))
      const replacement = renderTurn(turn, { convId: targetConvId })
      if (wasOpen) {
        const newDetails = replacement.querySelector('.agy-supplier-thinking')
        if (newDetails) {
          newDetails.open = true
          newDetails.setAttribute('open', '')
          const newTrace = newDetails.querySelector('.trace')
          if (newTrace) newTrace.scrollTop = oldTraceScroll
        }
      }
      if (wasToolsOpen) {
        const newTools = replacement.querySelector('.agy-supplier-tools')
        if (newTools) {
          newTools.open = true
          newTools.setAttribute('open', '')
        }
      }
      el.replaceWith(replacement)
    } else {
      findThread()?.appendChild(renderTurn(turn, { convId: targetConvId }))
    }
    if (wasNearBottom) scrollConversationToBottom()
  }

  async function dispatchPrompt(prompt, selected, reasoning, { clearFromComposer = false } = {}) {
    if (!prompt || !selected) return
    if (state.pending.size >= 2 || state.creating) return

    const composer = findComposer()
    const hasAttachment = Boolean(clearFromComposer && composer?.querySelector('img, [data-testid*="attachment"], [data-testid*="file-chip"]'))
    if (hasAttachment) {
      showLandingStatus(t("注意：供应商直连暂不支持转发图片或文件附件，仅发送文本内容。"), false, { timeoutMs: 4000 })
    }

    const landing = !hasConversationView()
    if (landing && !canCreateConversation()) {
      showLandingStatus(t("当前页无法自动新建会话，请先点左侧「新建会话」并进入聊天页后再发送。"), true)
      return
    }
    state.creating = true
    if (landing) {
      showLandingStatus(t("正在创建新的供应商会话…"), false, { timeoutMs: 0 })
      try {
        await createLandingConversation(prompt, selected.ref)
        state.lastConversationId = conversationId()
        showLandingStatus(t("已进入新会话，正在请求供应商…"), false, { timeoutMs: 3000 })
      } catch (error) {
        state.creating = false
        showLandingStatus(t("创建会话失败：{0}", error?.message || error), true)
        return
      }
    }
    if (clearFromComposer) {
      const ed = findEditor()
      if (ed) clearEditor(ed)
    }
    state.creating = false

    const targetConvId = conversationId()
    if (landing) {
      const previous = readHistory('agySupplierHistory:/')
      if (previous.length) writeHistory(previous, historyKeyFor(targetConvId))
      try {
        localStorage.removeItem('agySupplierHistory:/')
        localStorage.removeItem('agySupplierSelection:/')
        localStorage.setItem(selectionKeyFor(targetConvId), selected.ref)
      } catch {}
    }

    const nativeSnapshot = await nativeDialogMessages()
    const id = uid()
    const turn = {
      id,
      prompt,
      label: selected.label,
      ref: selected.ref,
      effort: reasoning,
      trace: '',
      answer: '',
      at: Date.now(),
      nativeCountAtSend: nativeSnapshot.length,
      pending: true,
    }
    const key = historyKeyFor(targetConvId)
    const history = readHistory(key)
    history.push(turn)
    writeHistory(history, key)

    state.pending.add(id)
    state.requestConversations.set(id, targetConvId)
    state.liveTurns.set(id, { convId: targetConvId, turn: { ...turn }, lastWrite: Date.now() })
    touchWatchdog(id, targetConvId)
    renderTurn(turn, { live: true, convId: targetConvId })
    if (!landing && !hasAttachment) clearLandingStatus()

    if (!ensureBindings()) {
      state.pending.delete(id)
      state.requestConversations.delete(id)
      state.liveTurns.delete(id)
      clearRequestTimers(id)
      updateTurn(id, { pending: false, answer: '', error: '供应商标记桥未连接，请重启 Antigravity 让插件 sidecar 完成注入。' }, targetConvId)
      return
    }
    const payload = {
      type: 'complete',
      requestId: id,
      conversationId: targetConvId,
      ref: selected.ref,
      reasoning,
      toolsMode: state.mixConfig?.chatToolsMode || 'web_readonly',
      messages: await collectContext(prompt),
      system: 'You are a helpful assistant answering inside the Antigravity chat box through a custom supplier model. Be concise, accurate, and format code in Markdown fenced blocks.',
    }
    try {
      globalThis.__agySupplierBridge(JSON.stringify(payload))
    } catch (error) {
      state.pending.delete(id)
      state.requestConversations.delete(id)
      state.liveTurns.delete(id)
      clearRequestTimers(id)
      updateTurn(id, { pending: false, error: `无法调用供应商桥：${error?.message || error}` }, targetConvId)
    }
  }

  async function submitCustom() {
    const editor = findEditor()
    const selected = state.selected
    if (!editor || !selected) return
    const prompt = (editor.innerText || '').trim()
    if (!prompt) return
    await dispatchPrompt(prompt, selected, state.reasoning, { clearFromComposer: true })
  }

  async function copyTextWithFallback(text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
        return true
      }
    } catch {}
    try {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select?.()
      const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
      ta.remove()
      return Boolean(ok)
    } catch {
      return false
    }
  }

  function flashButtonLabel(btn, okText, failText, originalText, ok) {
    btn.textContent = ok ? okText : failText
    setTimeout(() => { btn.textContent = originalText }, 1500)
  }

  const hostApi = {
    version: VERSION,
    locale,
    localeSetting: setting,
    setCatalog(catalog) {
      state.catalog = Array.isArray(catalog) ? catalog : []
      state.lastConversationId = conversationId()
      if (!state.selected) {
        state.selected = loadSelection()
        state.reasoning = loadReasoning(state.selected?.ref)
      } else {
        state.selected = modelByRef(state.selected.ref) || state.selected
      }
      reconcileStalePending(state.lastConversationId)
      refreshMenu(true)
      applyTrigger()
      syncTurns()
      return { ok: true, models: allModels().length }
    },
    delta(requestId, text, convId) {
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      let live = state.liveTurns.get(requestId)
      if (!live) {
        const stored = readHistory(historyKeyFor(targetConvId)).find(t => t.id === requestId)
        if (!stored) return false
        live = { convId: targetConvId, turn: { ...stored }, lastWrite: 0 }
        state.liveTurns.set(requestId, live)
      }
      live.turn.answer = `${live.turn.answer || ''}${text || ''}`
      touchWatchdog(requestId, targetConvId)
      if (Date.now() - live.lastWrite >= 400) flushLiveTurn(requestId)
      if (targetConvId === conversationId()) {
        const body = document.querySelector(`[data-agy-supplier-turn="${safeEscape(requestId)}"] .agy-supplier-body`)
        if (body) {
          const shouldScroll = isNearBottom()
          body.innerHTML = renderMarkdown(live.turn.answer)
          const caret = document.createElement('span')
          caret.className = 'agy-supplier-caret'
          body.appendChild(caret)
          if (shouldScroll) scrollConversationToBottom()
        }
      }
      return true
    },
    reasoning(requestId, text, convId) {
      if (!text) return false
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      let live = state.liveTurns.get(requestId)
      if (!live) {
        const stored = readHistory(historyKeyFor(targetConvId)).find(t => t.id === requestId)
        if (!stored) return false
        live = { convId: targetConvId, turn: { ...stored }, lastWrite: 0 }
        state.liveTurns.set(requestId, live)
      }
      live.turn.trace = `${live.turn.trace || ''}${text}`
      touchWatchdog(requestId, targetConvId)
      if (Date.now() - live.lastWrite >= 400) flushLiveTurn(requestId)
      if (targetConvId === conversationId()) {
        const turnEl = document.querySelector(`[data-agy-supplier-turn="${safeEscape(requestId)}"]`)
        if (turnEl) {
          const shouldScroll = isNearBottom()
          const assistant = turnEl.querySelector('.agy-supplier-assistant')
          const body = turnEl.querySelector('.agy-supplier-body')
          let details = turnEl.querySelector('.agy-supplier-thinking')
          if (!details) {
            details = document.createElement('details')
            details.className = 'agy-supplier-thinking'
            const summary = document.createElement('summary')
            const sLabel = document.createElement('span')
            sLabel.className = 'agy-supplier-thinking-label'
            const copyTrace = document.createElement('button')
            copyTrace.type = 'button'
            copyTrace.className = 'agy-supplier-action'
            copyTrace.setAttribute('data-agy-supplier-copy-trace', requestId)
            copyTrace.textContent = t("复制思考")
            summary.append(sLabel, copyTrace)
            const trace = document.createElement('div')
            trace.className = 'trace'
            details.append(summary, trace)
            assistant?.insertBefore(details, body)
          }
          details.querySelector('.agy-supplier-thinking-label').textContent = t("思考过程 · {0} 字", live.turn.trace.length)
          const traceEl = details.querySelector('.trace')
          traceEl.textContent = live.turn.trace
          if (body && !live.turn.answer) {
            body.textContent = t("正在思考…")
            const caret = document.createElement('span')
            caret.className = 'agy-supplier-caret'
            body.appendChild(caret)
          }
          if (shouldScroll) scrollConversationToBottom()
        }
      }
      return true
    },
    toolEvent(requestId, ev, convId) {
      if (!ev || !ev.name) return false
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      let live = state.liveTurns.get(requestId)
      if (!live) {
        const stored = readHistory(historyKeyFor(targetConvId)).find(t => t.id === requestId)
        if (!stored) return false
        live = { convId: targetConvId, turn: { ...stored }, lastWrite: 0 }
        state.liveTurns.set(requestId, live)
      }
      const list = Array.isArray(live.turn.tools) ? [...live.turn.tools] : []
      const idx = list.findIndex(item => item.id === ev.id)
      if (idx >= 0) list[idx] = { ...list[idx], ...ev }
      else list.push(ev)
      live.turn.tools = list
      touchWatchdog(requestId, targetConvId)
      if (Date.now() - live.lastWrite >= 400) flushLiveTurn(requestId)
      if (targetConvId === conversationId()) {
        const turnEl = document.querySelector(`[data-agy-supplier-turn="${safeEscape(requestId)}"]`)
        if (turnEl) {
          const shouldScroll = isNearBottom()
          const assistant = turnEl.querySelector('.agy-supplier-assistant')
          const body = turnEl.querySelector('.agy-supplier-body')
          let toolsEl = turnEl.querySelector('.agy-supplier-tools')
          if (!toolsEl) {
            toolsEl = document.createElement('details')
            toolsEl.className = 'agy-supplier-tools'
            toolsEl.append(document.createElement('summary'), Object.assign(document.createElement('div'), { className: 'agy-supplier-tools-list' }))
            assistant?.insertBefore(toolsEl, body)
          }
          const running = list.find(t => t.status === 'running')
          const names = [...new Set(list.map(t => t.name))].slice(0, 4).join(', ')
          toolsEl.querySelector('summary').textContent = running
            ? t("正在调用 {0}… ({1})", running.name, list.length)
            : t("工具调用 · {0} 次 ({1})", list.length, names)
          const tList = toolsEl.querySelector('.agy-supplier-tools-list')
          tList.replaceChildren(...list.map(item => {
            const row = document.createElement('div')
            row.className = 'agy-supplier-tool-item'
            const dot = document.createElement('span')
            dot.className = 'agy-supplier-tool-dot'
            dot.setAttribute('data-status', item.status || 'running')
            const txt = document.createElement('span')
            const argHint = item.args?.query || item.args?.url || item.args?.path || item.args?.pattern || item.args?.command || ''
            txt.textContent = `${item.name}${argHint ? `(${String(argHint).slice(0, 50)})` : ''}${item.summary ? ` → ${diagnostic(item.summary)}` : ''}`
            row.append(dot, txt)
            return row
          }))
          if (body && !live.turn.answer && running) {
            body.textContent = t("正在执行 {0}…", running.name)
            const caret = document.createElement('span')
            caret.className = 'agy-supplier-caret'
            body.appendChild(caret)
          }
          if (shouldScroll) scrollConversationToBottom()
        }
      }
      return true
    },
    complete(requestId, text, convId, trace) {
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      const live = state.liveTurns.get(requestId)
      state.pending.delete(requestId)
      state.requestConversations.delete(requestId)
      clearRequestTimers(requestId)
      const patch = { answer: text || '', pending: false, error: null, stopped: false }
      if (trace) patch.trace = trace
      else if (live?.turn?.trace) patch.trace = live.turn.trace
      updateTurn(requestId, patch, targetConvId)
      state.liveTurns.delete(requestId)
      return true
    },
    stopped(requestId, convId) {
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      const live = state.liveTurns.get(requestId)
      state.pending.delete(requestId)
      state.requestConversations.delete(requestId)
      clearRequestTimers(requestId)
      const patch = { pending: false, error: null, stopped: true }
      if (live?.turn?.answer) patch.answer = live.turn.answer
      if (live?.turn?.trace) patch.trace = live.turn.trace
      updateTurn(requestId, patch, targetConvId)
      state.liveTurns.delete(requestId)
      return true
    },
    error(requestId, message, convId) {
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      const live = state.liveTurns.get(requestId)
      state.pending.delete(requestId)
      state.requestConversations.delete(requestId)
      clearRequestTimers(requestId)
      const patch = { pending: false, error: String(message || "供应商调用失败"), stopped: false }
      if (live?.turn?.answer) patch.answer = live.turn.answer
      if (live?.turn?.trace) patch.trace = live.turn.trace
      updateTurn(requestId, patch, targetConvId)
      state.liveTurns.delete(requestId)
      return true
    },
    setMixConfig(cfg) {
      saveMixConfigLocal(cfg)
      applyTrigger()
      refreshMenu(true)
      return { ok: true, mixConfig: { ...state.mixConfig } }
    },
    state() {
      return { version: VERSION, conversationId: conversationId(), selected: state.selected, reasoning: state.reasoning, pendingReasoning: state.pendingReasoning, mixConfig: { ...state.mixConfig }, models: allModels().length, pending: [...state.pending], bridgeReady: state.bridgeReady, creating: state.creating }
    },
    ping() { ensureBindings(); return true },
    dispose() {
      clearInterval(state.timer)
      if (state.landingTimer) { clearTimeout(state.landingTimer); state.landingTimer = null }
      for (const id of [...state.stopTimers.keys()]) clearRequestTimers(id)
      for (const observer of state.observers) observer.disconnect()
      document.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('click', onClick, true)
      window.removeEventListener?.('popstate', onPopState)
      document.querySelectorAll('[data-agy-supplier-active]').forEach(el => {
        el.removeAttribute('data-agy-supplier-active')
        el.querySelectorAll('.agy-supplier-selected-label').forEach(lbl => lbl.remove())
        restoreTriggerAttributes(el)
      })
      document.querySelectorAll('[data-agy-supplier-mix-on]').forEach(el => {
        el.removeAttribute('data-agy-supplier-mix-on')
      })
      document.querySelectorAll('[data-agy-supplier-suppress-native-check]').forEach(el => {
        el.removeAttribute('data-agy-supplier-suppress-native-check')
      })
      document.querySelectorAll('[data-agy-supplier-hide-empty]').forEach(el => {
        el.removeAttribute('data-agy-supplier-hide-empty')
      })
      document.querySelectorAll('[data-agy-supplier-menu],[data-agy-supplier-thread],[data-agy-supplier-turn],[data-agy-supplier-status],#agy-supplier-style').forEach(el => el.remove())
      delete globalThis.__agySupplier
      delete globalThis.__agySupplierHost
    },
  }

  function isNativeModelPanelSelection(target) {
    if (!target || target.closest?.('[data-agy-supplier-menu]')) return false
    if (target.closest?.('[data-testid="model-selector-effort-option"]')) return true
    const panel = target.closest?.('[data-testid="model-selector-panel"]')
    const radio = target.closest?.('[role="menuitemradio"]')
    if (radio && !radio.hasAttribute('data-agy-supplier-item') && (panel || document.querySelector('[data-testid="model-selector-panel"]'))) {
      return true
    }
    const item = target.closest?.('[role="menuitem"]')
    if (panel && item && !item.hasAttribute('data-agy-supplier-item')) return true
    return false
  }

  function isOpenListbox() {
    for (const lb of document.querySelectorAll('[role="listbox"]')) {
      if (lb.hidden || lb.style?.display === 'none' || lb.getAttribute?.('aria-hidden') === 'true') continue
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(lb) : null
      if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) continue
      if (typeof lb.getBoundingClientRect === 'function') {
        const rect = lb.getBoundingClientRect()
        if (!rect || rect.width <= 0 || rect.height <= 0) continue
        const hasOptions = typeof lb.querySelector === 'function'
          ? Boolean(lb.querySelector('[role="option"], [role="menuitem"], li, button'))
          : false
        const hasContent = hasOptions || Boolean(lb.children?.length) || Boolean((lb.textContent || '').trim())
        if (!hasContent) continue
      }
      if (typeof lb.getClientRects === 'function') {
        if (lb.getClientRects().length > 0) return true
      } else {
        return true
      }
    }
    return false
  }

  function isInlineMessageEdit(target) {
    return Boolean(target?.closest?.(
      '[data-agy-ext-root], [data-powertools-edit], [data-agy-powertools-edit], [data-agy-inline-edit], .agy-inline-edit, [data-testid="user-input-step"]',
    ))
  }

  function isSendWithModEnterEnabled() {
    if (globalThis.__agySendWithModEnter === true) return true
    try {
      for (const key of ['sendWithModEnter', 'antigravity.sendWithModEnter']) {
        if (localStorage?.getItem?.(key) === 'true') return true
      }
    } catch {}
    return false
  }

  function onKeyDown(event) {
    if ((event.key === 'Enter' || event.key === ' ') && isNativeModelPanelSelection(event.target)) {
      clearSupplierSelection()
      return
    }
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.isComposing || event.keyCode === 229 || event.key === 'Process') return
    if (isOpenListbox() || isInlineMessageEdit(event.target)) return
    if (isSendWithModEnterEnabled() && !(event.ctrlKey || event.metaKey)) return
    if (!state.selected || !findComposer()?.contains(event.target)) return
    if (!hasConversationView() && !canCreateConversation()) return
    event.preventDefault()
    event.stopImmediatePropagation()
    void submitCustom()
  }

  function onClick(event) {
    const closeStatus = event.target.closest?.('[data-agy-supplier-close-status]')
    if (closeStatus) {
      event.preventDefault()
      event.stopImmediatePropagation()
      clearLandingStatus()
      return
    }
    const stop = event.target.closest?.('[data-agy-supplier-stop]')
    if (stop) {
      event.preventDefault()
      event.stopImmediatePropagation()
      const id = stop.getAttribute('data-agy-supplier-stop')
      const convId = state.requestConversations.get(id) || conversationId()
      stop.disabled = true
      stop.textContent = t("正在停止…")
      try { globalThis.__agySupplierBridge?.(JSON.stringify({ type: 'abort', requestId: id })) } catch {}
      if (!state.stopTimers.has(id)) {
        const timer = setTimeout(() => {
          state.stopTimers.delete(id)
          if (state.pending.has(id)) hostApi.stopped(id, convId)
        }, 2500)
        timer.unref?.()
        state.stopTimers.set(id, timer)
      }
      return
    }
    const copyCode = event.target.closest?.('[data-agy-supplier-copy-code]')
    if (copyCode) {
      event.preventDefault()
      event.stopImmediatePropagation()
      const wrap = copyCode.closest('.agy-supplier-codewrap')
      const codeText = wrap?.querySelector('pre code')?.textContent || ''
      if (codeText) {
        void copyTextWithFallback(codeText).then(ok => flashButtonLabel(copyCode, t("已复制"), t("复制失败"), t("复制代码"), ok))
      }
      return
    }
    const copyTrace = event.target.closest?.('[data-agy-supplier-copy-trace]')
    if (copyTrace) {
      event.preventDefault()
      event.stopImmediatePropagation()
      const id = copyTrace.getAttribute('data-agy-supplier-copy-trace')
      const live = state.liveTurns.get(id)?.turn
      const turn = live || readHistory().find(item => item.id === id)
      if (turn?.trace) {
        void copyTextWithFallback(turn.trace).then(ok => flashButtonLabel(copyTrace, t("已复制"), t("复制失败"), t("复制思考"), ok))
      }
      return
    }
    const copy = event.target.closest?.('[data-agy-supplier-copy]')
    if (copy) {
      event.preventDefault()
      event.stopImmediatePropagation()
      const id = copy.getAttribute('data-agy-supplier-copy')
      const turn = readHistory().find(item => item.id === id)
      if (turn?.answer) {
        void copyTextWithFallback(turn.answer).then(ok => flashButtonLabel(copy, t("已复制"), t("复制失败"), t("复制"), ok))
      }
      return
    }
    const retry = event.target.closest?.('[data-agy-supplier-retry]')
    if (retry) {
      event.preventDefault()
      event.stopImmediatePropagation()
      const id = retry.getAttribute('data-agy-supplier-retry')
      const turn = readHistory().find(item => item.id === id)
      if (turn?.prompt) {
        const model = modelByRef(turn.ref) || state.selected || { ref: turn.ref, label: turn.label }
        const effort = turn.effort ?? state.reasoning ?? ''
        void dispatchPrompt(turn.prompt, model, effort, { clearFromComposer: false })
      }
      return
    }
    const del = event.target.closest?.('[data-agy-supplier-delete]')
    if (del) {
      event.preventDefault()
      event.stopImmediatePropagation()
      const id = del.getAttribute('data-agy-supplier-delete')
      const key = historyKey()
      const next = readHistory(key).filter(item => item.id !== id)
      writeHistory(next, key)
      document.querySelector(`[data-agy-supplier-turn="${safeEscape(id)}"]`)?.remove()
      syncTurns()
      return
    }
    const mixToggle = event.target.closest?.('[data-agy-supplier-mix-toggle]') || event.target.closest?.('[data-agy-supplier-mix-row]')
    if (mixToggle) {
      event.preventDefault()
      event.stopImmediatePropagation()
      toggleMixConfig(mixToggle.getAttribute('data-agy-supplier-mix-toggle') || mixToggle.getAttribute('data-agy-supplier-mix-row'))
      return
    }
    const chatToolsBtn = event.target.closest?.('[data-agy-supplier-chat-tools]')
    if (chatToolsBtn) {
      event.preventDefault()
      event.stopImmediatePropagation()
      setChatToolsMode(chatToolsBtn.getAttribute('data-agy-supplier-chat-tools'))
      return
    }
    const effort = event.target.closest?.('[data-agy-supplier-effort]')
    if (effort) {
      event.preventDefault()
      event.stopImmediatePropagation()
      setReasoning(effort.getAttribute('data-agy-supplier-effort') || '')
      return
    }
    const custom = event.target.closest?.('[data-agy-supplier-item]')
    if (custom) {
      event.preventDefault()
      event.stopImmediatePropagation()
      selectFromMenu(custom.getAttribute('data-ref'))
      return
    }
    if (isNativeModelPanelSelection(event.target)) {
      clearSupplierSelection()
      return
    }
    if (!state.selected) return
    const button = event.target.closest?.('button')
    if (!button || !findComposer()?.contains(button)) return
    const label = `${button.getAttribute('aria-label') || ''} ${button.title || ''} ${button.getAttribute('data-testid') || ''}`
    if (/send|submit|发送/i.test(label) && !/record|voice|attach|upload|stop|cancel/i.test(label)) {
      if (!hasConversationView() && !canCreateConversation()) return
      event.preventDefault()
      event.stopImmediatePropagation()
      void submitCustom()
    }
  }

  function onPopState() {
    syncConversationChange()
  }

  function tick() {
    css()
    ensureBindings()
    if (syncConversationChange()) return
    applyTrigger()
    refreshMenu(false)
    syncNativeModelMarks()
    syncTurns()
  }

  document.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('click', onClick, true)
  window.addEventListener?.('popstate', onPopState)
  let menuScheduled = false
  let turnsScheduled = false
  const scheduleTurnsSync = () => {
    if (turnsScheduled) return
    turnsScheduled = true
    setTimeout(() => { turnsScheduled = false; syncTurns() }, 40)
  }
  state.observers.push(new MutationObserver(() => {
    syncConversationChange()
    const view = document.querySelector('[data-testid="conversation-view"]')
    if (view) {
      const current = conversationId()
      const hist = readHistory(historyKeyFor(current))
      if (hist.length) {
        const thread = findThread()
        const needsSync = !thread || hist.some(t => {
          const el = document.querySelector(`[data-agy-supplier-turn="${safeEscape(t.id)}"][data-agy-supplier-conversation="${safeEscape(current)}"]`)
          return !el || el.parentElement !== thread
        })
        if (needsSync) scheduleTurnsSync()
      }
    }
    const trigger = findTrigger()
    if (trigger && state.selected && !trigger.hasAttribute('data-agy-supplier-active')) applyTrigger()
    const panel = document.querySelector('[data-testid="model-selector-panel"]')
    if (panel && !panel.querySelector('[data-agy-supplier-menu]') && !menuScheduled) {
      menuScheduled = true
      setTimeout(() => { menuScheduled = false; refreshMenu(true); syncNativeModelMarks() }, 30)
    }
  }))
  state.observers[0].observe(document.documentElement, { childList: true, subtree: true })
  state.timer = setInterval(tick, 1200)
  state.timer.unref?.()
  globalThis.__agySupplier = hostApi
  globalThis.__agySupplierHost = {
    delta: (id, text, convId) => hostApi.delta(id, text, convId),
    reasoning: (id, text, convId) => hostApi.reasoning(id, text, convId),
    toolEvent: (id, ev, convId) => hostApi.toolEvent(id, ev, convId),
    stopped: (id, convId) => hostApi.stopped(id, convId),
    complete: (id, text, convId, trace) => hostApi.complete(id, text, convId, trace),
    error: (id, message, convId) => hostApi.error(id, message, convId),
  }
  state.lastConversationId = conversationId()
  state.mixConfig = loadMixConfigLocal()
  state.selected = loadSelection()
  state.reasoning = loadReasoning(state.selected?.ref)
  reconcileStalePending(state.lastConversationId)
  tick()
  return { ok: true, version: VERSION, models: allModels().length }
})
