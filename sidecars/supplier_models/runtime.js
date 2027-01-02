(({ locale, setting, t, diagnostic, runtimeHash = '' }) => {
  const VERSION = '1.7.6'
  if (globalThis.__agySupplier?.version === VERSION && globalThis.__agySupplier.locale === locale && globalThis.__agySupplier.localeSetting === setting && (!runtimeHash || globalThis.__agySupplier.runtimeHash === runtimeHash)) { globalThis.__agySupplier.ping?.(); return 'already-installed' }
  globalThis.__agySupplier?.dispose?.()

  const MIX_KEY = 'agySupplierMixConfig'
  const LAST_SELECTION_KEY = 'agySupplierLastSelection'
  const VARIANT_KEY = 'agySupplierAdapterVariants'
  const UI_FOLD_KEY = 'agySupplierUiFold'
  const MAX_ATTACH_IMAGES = 4
  const MAX_ATTACH_IMAGE_BYTES = 4 * 1024 * 1024
  const CHAT_TOOLS = [
    { value: 'off', label: t("仅聊天"), hint: t("纯文字对话，不联网不读文件") },
    { value: 'web_readonly', label: t("联网只读"), hint: t("允许联网搜索并读取当前目录文件") },
    { value: 'full', label: t("联网读写"), hint: t("允许联网、读写文件并执行命令") },
  ]
  const DEFAULT_EFFORT_KEYS = ['low', 'medium', 'high', 'xhigh']
  const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  const EFFORT_CATALOG = {
    '': { value: '', label: t("默认"), hint: t("按模型默认设置") },
    off: { value: 'off', label: t("关闭") },
    minimal: { value: 'minimal', label: t("极低") },
    low: { value: 'low', label: t("低") },
    medium: { value: 'medium', label: t("中") },
    high: { value: 'high', label: t("高") },
    xhigh: { value: 'xhigh', label: t("极高") },
    max: { value: 'max', label: t("最高") },
  }

  const state = {
    version: VERSION,
    catalog: [],
    selected: null,
    reasoning: '',
    pendingReasoning: null,
    adapterVariants: {},
    uiFold: { settings: false },
    mixConfig: { blindReviewMix: false, swarmMix: false, chatToolsMode: 'web_readonly' },
    pending: new Set(),
    requestConversations: new Map(),
    liveTurns: new Map(),
    stopTimers: new Map(),
    watchdogs: new Map(),
    observers: [],
    timer: null,
    landingTimer: null,
    observerTimer: null,
    lastConversationId: '',
    lastSyncedWorkspace: '',
    hydratedConvs: new Set(),
    emptyHistories: new Set(),
    historySyncTimers: new Map(),
    historyIdsCache: new Map(),
    uiState: { lastSelection: '', selections: {}, reasoning: {} },
    bridgeReady: false,
    creating: false,
    openSubmenu: null,
    submenuCloseTimer: null,
    effortPopoverOpen: false,
    nativeCountCache: new Map(),
    nativeCountInflight: new Set(),
    lastDomNativeCount: new Map(),
  }

  const conversationId = () => {
    const match = location.pathname.match(/\/c\/([a-zA-Z0-9_-]+)/)
    return match ? match[1] : location.pathname
  }
  const isLandingRoute = (convId = conversationId()) => {
    if (hasConversationView()) return false
    const p = String(location.pathname || '')
    if (/\/c\/([a-zA-Z0-9_-]+)/.test(p)) return false
    return convId === '/' || convId === '' || /^\/(?:new|home)?\/?$/i.test(String(convId || ''))
  }
  const selectionKeyFor = (convId = conversationId()) => `agySupplierSelection:${convId}`
  const historyKeyFor = (convId = conversationId()) => `agySupplierHistory:${convId}`
  const selectionKey = () => selectionKeyFor(conversationId())
  const historyKey = () => historyKeyFor(conversationId())
  const reasoningKey = ref => `agySupplierReasoning:${ref}`
  const findComposer = anchor => (
    anchor?.closest?.('[data-testid="agent-input-box"], .surface-composer-card')
    || document.querySelector('[data-testid="conversation-view"] [data-testid="agent-input-box"]')
    || document.querySelector('[data-testid="agent-input-box"]')
    || document.querySelector('[data-testid="conversation-view"] .surface-composer-card')
    || document.querySelector('.surface-composer-card')
  )
  const findTrigger = anchor => (
    findComposer(anchor)?.querySelector?.('[data-testid="model-selector-trigger"]')
    || document.querySelector('[data-testid="model-selector-trigger"]')
  )
  const findEditor = anchor => {
    const c = findComposer(anchor)
    return c?.querySelector?.('[contenteditable="true"][data-lexical-editor="true"]')
      || c?.querySelector?.('[contenteditable="true"]')
      || c?.querySelector?.('textarea')
      || null
  }
  const readEditorText = editor => {
    if (!editor) return ''
    if (String(editor.tagName || '').toUpperCase() === 'TEXTAREA') return String(editor.value || '')
    return String(editor.innerText || editor.textContent || '')
  }
  const hasConversationView = () => Boolean(document.querySelector('[data-testid="conversation-view"]'))
  const allModels = () => state.catalog.flatMap(p => (p.models || []).map(m => ({ ...m, providerId: p.id, providerName: p.name, protocol: p.protocol, ui: p.ui })))
  const modelByRef = ref => allModels().find(m => m.ref === ref) || null
  const providerById = id => state.catalog.find(p => p.id === id) || null
  const hasVariantSelector = p => Boolean(p?.ui?.variantSelector?.enabled)
  const selectionVariantConfig = sel => {
    if (!sel) return null
    const ui = sel.ui || providerById(sel.providerId)?.ui
    return ui?.variantSelector?.enabled ? ui : null
  }
  function parseVariantModelSlug(modelStr, autoId = 'auto') {
    const raw = String(modelStr || '').trim()
    const slash = raw.indexOf('/')
    if (slash > 0) return { variantId: raw.slice(0, slash).toLowerCase(), baseModel: raw.slice(slash + 1) }
    return { variantId: autoId || 'auto', baseModel: raw }
  }
  function formatCompactModelTitle(slug) {
    const clean = String(slug || '').trim()
    const m = clean.match(/^gpt-([0-9.]+)-([a-z0-9-]+)$/i)
    if (m) {
      const tail = m[2].split('-').map(s => s ? (s[0].toUpperCase() + s.slice(1)) : '').join(' ')
      return `GPT-${m[1]} ${tail}`
    }
    return clean.replace(/^gpt-/i, 'GPT-')
  }
  function formatVariantBadge(variantId, vs) {
    const clean = String(variantId || vs?.autoId || 'auto').toLowerCase()
    if (vs?.autoId && clean === vs.autoId) return t(vs.autoLabel || "自动")
    const num = clean.match(/^acc(\d+)$/)
    if (num) return t("{0}号", num[1])
    return clean
  }
  function formatVariantPillShort(variantId, vs) {
    const clean = String(variantId || vs?.autoId || 'auto').toLowerCase()
    if (vs?.autoId && clean === vs.autoId) return t(vs.autoLabel || "自动")
    const num = clean.match(/^acc(\d+)$/)
    if (num) return num[1]
    return clean
  }
  function readLiveVariantQuotas(quotaGlobalKey) {
    const map = {}
    if (!quotaGlobalKey) return map
    try {
      const root = globalThis[quotaGlobalKey]
      const list = root?.bundle?.sidebarAccounts || root?.accounts || root?.variants
      if (!Array.isArray(list)) return map
      for (const acc of list) {
        if (!acc || !acc.id) continue
        const h5 = typeof acc.fiveHour?.remainingPercent === 'number' ? Math.round(acc.fiveHour.remainingPercent) : null
        const w7 = typeof acc.weekly?.remainingPercent === 'number' ? Math.round(acc.weekly.remainingPercent) : null
        map[String(acc.id).toLowerCase()] = {
          h5,
          w7,
          label: acc.label || acc.shortName || acc.id,
        }
      }
    } catch {}
    return map
  }
  function quotaTone(pct) {
    if (typeof pct !== 'number' || !Number.isFinite(pct)) return 'none'
    return pct < 10 ? 'critical' : pct < 25 ? 'warning' : 'ok'
  }
  function loadAdapterVariantsLocal() {
    try {
      const parsed = JSON.parse(localStorage.getItem(VARIANT_KEY) || '{}')
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ...parsed } : {}
    } catch { return {} }
  }
  function saveAdapterVariantLocal(providerId, variantId) {
    const pid = String(providerId || '').trim()
    const clean = String(variantId || '').trim().toLowerCase()
    if (!pid || !clean) return clean
    state.adapterVariants = { ...(state.adapterVariants || {}), [pid]: clean }
    try { localStorage.setItem(VARIANT_KEY, JSON.stringify(state.adapterVariants)) } catch {}
    return clean
  }
  function loadUiFoldLocal() {
    try {
      const parsed = JSON.parse(localStorage.getItem(UI_FOLD_KEY) || '{}')
      return { settings: Boolean(parsed?.settings) }
    } catch { return { settings: false } }
  }
  function saveUiFoldLocal(next) {
    state.uiFold = { settings: Boolean(next?.settings) }
    try { localStorage.setItem(UI_FOLD_KEY, JSON.stringify(state.uiFold)) } catch {}
    return state.uiFold
  }
  function toggleSettingsFold() {
    saveUiFoldLocal({ settings: !state.uiFold?.settings })
    refreshMenu(true)
  }
  function selectAdapterVariant(providerId, variantId) {
    const pid = String(providerId || '').trim()
    const clean = saveAdapterVariantLocal(pid, variantId)
    if (state.selected && state.selected.providerId === pid && selectionVariantConfig(state.selected)) {
      const vs = selectionVariantConfig(state.selected)?.variantSelector
      const { baseModel } = parseVariantModelSlug(state.selected.model, vs?.autoId)
      const nextModel = modelByRef(`${pid}::${clean}/${baseModel}`)
      if (nextModel && nextModel.ref !== state.selected.ref) {
        if (state.reasoning) state.pendingReasoning = state.reasoning
        saveSelection(nextModel)
        return
      }
    }
    refreshMenu(true)
  }
  function summarizeSettings() {
    const parts = []
    const mode = state.mixConfig?.chatToolsMode || 'web_readonly'
    if (mode === 'off') parts.push(t("仅聊"))
    else if (mode === 'full') parts.push(t("读写"))
    else parts.push(t("只读"))
    const b = Boolean(state.mixConfig?.blindReviewMix)
    const s = Boolean(state.mixConfig?.swarmMix)
    if (b && s) parts.push(t("双混"))
    else if (b) parts.push(t("复核"))
    else if (s) parts.push(t("蜂群"))
    if (state.mixConfig?.hideUpgradeBanner) parts.push(t("隐藏升级"))
    return parts.join(' · ')
  }
  const effortLabel = value => EFFORT_CATALOG[value || '']?.label || t("默认")
  const effortsForModel = model => {
    if (!model) return [EFFORT_CATALOG[''], ...DEFAULT_EFFORT_KEYS.map(k => EFFORT_CATALOG[k])]
    const raw = Array.isArray(model.reasoningEfforts) ? model.reasoningEfforts : DEFAULT_EFFORT_KEYS
    const keys = EFFORT_ORDER.filter(k => raw.includes(k))
    if (!keys.length) return []
    return [EFFORT_CATALOG[''], ...keys.map(k => EFFORT_CATALOG[k])]
  }
  const effortsForModels = models => {
    const list = Array.isArray(models) ? models : []
    if (!list.length) return []
    if (list.length === 1) return effortsForModel(list[0])
    const union = new Set()
    for (const m of list) {
      for (const opt of effortsForModel(m)) {
        if (opt.value) union.add(opt.value)
      }
    }
    if (!union.size) return []
    return [EFFORT_CATALOG[''], ...EFFORT_ORDER.filter(k => union.has(k)).map(k => EFFORT_CATALOG[k])]
  }
  const effortsForProvider = provider => effortsForModels(provider?.models)
  const normalizeEffortForModel = (value, model) => {
    const v = String(value || '')
    if (!v) return ''
    if (!model) return Object.prototype.hasOwnProperty.call(EFFORT_CATALOG, v) ? v : ''
    const opts = effortsForModel(model)
    return opts.some(o => o.value === v) ? v : ''
  }
  const formatSeconds = ms => {
    const sec = Math.max(0.1, Number(ms || 0) / 1000)
    return sec >= 10 ? `${Math.round(sec)}s` : `${sec.toFixed(1)}s`
  }
  const safeEscape = s => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') ? CSS.escape(String(s)) : String(s).replace(/["\\]/g, '\\$&')

  function fiberValue(anchor, predicate) {
    const fiber = anchor?.[Object.keys(anchor).find(key => key.startsWith('__reactFiber$'))]
    for (let node = fiber; node; node = node.return) {
      const value = node.tag === 10 ? node.memoizedProps?.value : undefined
      if (value && predicate(value)) return value
    }
    return null
  }
  function fiberFallbackAnchor(anchor) {
    return anchor || findComposer() || document.querySelector('#root')?.firstElementChild || document.body?.firstElementChild
  }
  function nativeService(anchor) {
    const fromFiber = fiberValue(fiberFallbackAnchor(anchor), value => typeof value.startCascade === 'function' && typeof value.sendUserCascadeMessage === 'function')
    if (fromFiber) return fromFiber
    try {
      const fromAdapter = globalThis.__agyNativeAdapter?.service?.()
      if (typeof fromAdapter?.startCascade === 'function') return fromAdapter
    } catch {}
    return null
  }
  function nativeRouter(anchor) {
    const fromFiber = fiberValue(fiberFallbackAnchor(anchor), value => typeof value.navigate === 'function' && typeof value.buildRouteTree === 'function')
    if (fromFiber) return fromFiber
    try {
      const fromAdapter = globalThis.__agyNativeAdapter?.router?.()
      if (typeof fromAdapter?.navigate === 'function') return fromAdapter
    } catch {}
    return null
  }
  function canCreateConversation(anchor) {
    return Boolean(nativeService(anchor)?.startCascade && nativeRouter(anchor)?.navigate)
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

  function normalizeWorkspaceUri(raw) {
    const s = String(raw || '').trim()
    if (!s) return ''
    if (/^file:\/\/\//i.test(s)) return s.replace(/^file:\/\/\/([a-zA-Z])%3A/i, 'file:///$1:')
    if (/^[a-zA-Z]:[\\/]/.test(s) || /^\//.test(s)) return s
    return ''
  }

  function parseSshRemoteUri(raw) {
    const s = String(raw || '').trim()
    if (!s) return null
    const vs = s.match(/^vscode-remote:\/\/ssh-remote\+([^/?#]+)(\/[^?#]*)?/i)
    if (vs) {
      let host = vs[1]
      let remotePath = vs[2] || ''
      try { host = decodeURIComponent(host) } catch {}
      try { remotePath = decodeURIComponent(remotePath) } catch {}
      return host ? { host: host.trim(), remotePath } : null
    }
    const sh = s.match(/^ssh:\/\/([^/?#:]+)(?::\d+)?(\/[^?#]*)?/i)
    if (sh) {
      let host = sh[1]
      let remotePath = sh[2] || ''
      try { host = decodeURIComponent(host) } catch {}
      try { remotePath = decodeURIComponent(remotePath) } catch {}
      return host ? { host: host.trim(), remotePath } : null
    }
    return null
  }

  function detectRemoteSshContext(anchor) {
    const candidates = []
    try {
      const agent = nativeAgentState()
      candidates.push(
        agent?.trajectory?.metadata?.workspaces?.[0]?.workspaceFolderAbsoluteUri,
        agent?.workspaces?.[0]?.workspaceFolderAbsoluteUri,
        agent?.workspaceUris?.[0],
        agent?.metadata?.workspaceUris?.[0],
      )
    } catch {}
    try {
      const store = fiberValue(anchor || findComposer(), v => typeof v?.store?.getState === 'function')?.store
      const st = store?.getState?.()
      const cid = conversationId()
      if (cid && cid !== '/') {
        candidates.push(
          st?.cascades?.[cid]?.workspaceUris?.[0],
          st?.trajectory?.cascades?.[cid]?.workspaceUris?.[0],
          st?.newConvoWorkspace?.workspaceUrisByCascadeId?.[cid]?.[0],
          st?.trajectorySummaries?.summaries?.[cid]?.workspaces?.[0]?.workspaceFolderAbsoluteUri,
        )
      }
      const projects = Array.isArray(st?.sidebarProjects?.projects) ? st.sidebarProjects.projects : []
      const urlProject = new URLSearchParams(location.search || '').get('project')
      if (urlProject && urlProject !== 'outside-of-project') {
        const match = projects.find(p => p?.id === urlProject)
        if (Array.isArray(match?.folderUris)) candidates.push(match.folderUris[0])
      }
    } catch {}
    for (const cand of candidates) {
      const parsed = parseSshRemoteUri(cand)
      if (parsed) return { isRemote: true, remoteHost: parsed.host, remotePath: parsed.remotePath, workspaceUri: String(cand || '') }
    }
    if (globalThis.sshRemote?.kind === 'ssh') {
      const host = String(globalThis.sshRemote?.host || '').trim()
      if (host) return { isRemote: true, remoteHost: host, remotePath: '', workspaceUri: '' }
    }
    const titleMatch = String(document?.title || '').match(/(?:\(|\[)\s*SSH:\s*([^\])]+?)\s*(?:\)|\])/i)
    if (titleMatch?.[1]?.trim()) {
      return { isRemote: true, remoteHost: titleMatch[1].trim(), remotePath: '', workspaceUri: '' }
    }
    return { isRemote: false, remoteHost: '', remotePath: '', workspaceUri: '' }
  }

  function resolveActiveWorkspaceUri(anchor) {
    try {
      const agent = nativeAgentState()
      const cand = agent?.trajectory?.metadata?.workspaces?.[0]?.workspaceFolderAbsoluteUri
        || agent?.workspaces?.[0]?.workspaceFolderAbsoluteUri
        || agent?.workspaceUris?.[0]
        || agent?.metadata?.workspaceUris?.[0]
      const norm = normalizeWorkspaceUri(cand)
      if (norm) return norm
    } catch {}
    try {
      const store = fiberValue(anchor || findComposer(), v => typeof v?.store?.getState === 'function')?.store
      const st = store?.getState?.()
      const projects = Array.isArray(st?.sidebarProjects?.projects) ? st.sidebarProjects.projects : []
      const urlProject = new URLSearchParams(location.search || '').get('project')
      if (urlProject && urlProject !== 'outside-of-project') {
        const match = projects.find(p => p?.id === urlProject)
        const uri = Array.isArray(match?.folderUris) ? normalizeWorkspaceUri(match.folderUris[0]) : ''
        if (uri) return uri
      }
      const cid = conversationId()
      if (cid && cid !== '/') {
        const direct = st?.cascades?.[cid]?.workspaceUris?.[0]
          || st?.trajectory?.cascades?.[cid]?.workspaceUris?.[0]
          || st?.newConvoWorkspace?.workspaceUrisByCascadeId?.[cid]?.[0]
          || st?.trajectorySummaries?.summaries?.[cid]?.workspaces?.[0]?.workspaceFolderAbsoluteUri
        const normDirect = normalizeWorkspaceUri(direct)
        if (normDirect) return normDirect
        for (const p of projects) {
          const ids = p?.cascadeIds || p?.conversationIds || []
          const convs = p?.conversations || []
          if ((Array.isArray(ids) && ids.includes(cid)) || (Array.isArray(convs) && convs.some(c => (c?.id || c?.cascadeId) === cid))) {
            const uri = Array.isArray(p?.folderUris) ? normalizeWorkspaceUri(p.folderUris[0]) : ''
            if (uri) return uri
          }
        }
      }
      const landing = selectedLandingProject(anchor)
      if (landing?.workspaceUris?.[0]) return landing.workspaceUris[0]
    } catch {}
    return ''
  }

  function syncWorkspaceToSidecar(anchor) {
    if (!ensureBindings()) return
    const cwd = resolveActiveWorkspaceUri(anchor)
    const remote = detectRemoteSshContext(anchor)
    const key = `${cwd}|${remote.isRemote ? remote.remoteHost : ''}|${remote.remotePath}`
    if ((!cwd && !remote.isRemote && !state.lastSyncedRemoteHost) || key === state.lastSyncedWorkspace) return
    state.lastSyncedWorkspace = key
    state.lastSyncedRemoteHost = remote.isRemote ? remote.remoteHost : ''
    try {
      globalThis.__agySupplierBridge(JSON.stringify({
        type: 'setWorkspace',
        cwd,
        isRemote: remote.isRemote,
        ...(remote.remoteHost ? { remoteHost: remote.remoteHost } : {}),
        ...(remote.remotePath ? { remotePath: remote.remotePath } : {}),
        ...(remote.workspaceUri ? { workspaceUri: remote.workspaceUri } : {}),
      }))
    } catch {}
  }

  function selectedLandingProject(anchor) {
    const store = fiberValue(anchor || findComposer(), v => typeof v?.store?.getState === 'function')?.store
    try {
      const state = store?.getState()
      const urlProject = new URLSearchParams(location.search || '').get('project')
      const selection = state?.newConvoResourceSelector
      const local = selection?.lastLocalSelection
      if (!urlProject && (selection?.isMagicWorkspaceSelected || selection?.isPseudoProjectSelected
        || ['standalone', 'magicWorkspace', 'pseudoProject'].includes(local?.kind))) return null
      const projectId = urlProject || (local?.kind === 'project' ? local.id : selection?.lastSelectedProjectId)
      if (!projectId || projectId === 'outside-of-project') return null
      const projects = state?.sidebarProjects?.projects || []
      const match = projects.find(project => project?.id === projectId)
      if (!match && (projects.length || !urlProject)) return null
      const selected = selection?.selectedEnvironmentByProject?.[projectId]
      const environmentId = selected?.type === 'environment' && typeof selected.id === 'string' ? selected.id.trim() : ''
      const workspaceUris = Array.isArray(match?.folderUris)
        ? match.folderUris.map(normalizeWorkspaceUri).filter(uri => uri.startsWith('file:///'))
        : []
      return { projectId, environmentId, workspaceUris }
    } catch { return null }
  }

  async function createLandingConversation(prompt = '', selectionRef = '', anchor = null) {
    const service = nativeService(anchor)
    const router = nativeRouter(anchor)
    if (!service?.startCascade || !router?.navigate) throw new Error(t("当前页面无法自动创建会话"))
    const id = crypto.randomUUID()
    if (selectionRef) {
      try { localStorage.setItem(selectionKeyFor(id), selectionRef) } catch {}
    }
    const project = selectedLandingProject(anchor)
    const request = { cascadeId: id, source: 1 }
    if (project) {
      request.projectEnvConfig = {
        projectId: project.projectId,
        target: project.environmentId
          ? { case: 'environmentId', value: project.environmentId }
          : { case: 'defaultProjectEnvironment', value: {} },
      }
    }
    await service.startCascade(request)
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
      if (ref) {
        const sep = ref.indexOf('::')
        return modelByRef(ref) || {
          ref,
          label: sep >= 0 ? `${ref.slice(0, sep)} / ${ref.slice(sep + 2)}` : ref,
          providerId: sep >= 0 ? ref.slice(0, sep) : '',
          model: sep >= 0 ? ref.slice(sep + 2) : ref,
        }
      }
      if (isLandingRoute(convId)) {
        const sticky = localStorage.getItem(LAST_SELECTION_KEY)
        if (sticky) return modelByRef(sticky) || null
      }
      return null
    } catch { return null }
  }
  // A missing selection alone can also mean an existing, native-only conversation.
  async function inheritForEmptyConversation() {
    const id = conversationId()
    try {
      if (state.selected || !state.emptyHistories.has(id) || localStorage.getItem(selectionKeyFor(id)) !== null) return
      const model = modelByRef(localStorage.getItem(LAST_SELECTION_KEY))
      if (!model) return
      const result = await nativeService()?.getCascadeTrajectory?.({ cascadeId: id })
      const steps = result?.trajectory?.steps
      if (!Array.isArray(steps) || steps.length || id !== conversationId() || state.selected
        || localStorage.getItem(selectionKeyFor(id)) !== null || localStorage.getItem(LAST_SELECTION_KEY) !== model.ref
        || readHistory().length || collectNativeDialog().length || collectDomDialog().length) return
      localStorage.setItem(selectionKeyFor(id), model.ref)
      syncUiStateToSidecar({ conversationId: id, selectedRef: model.ref })
      state.selected = model
      state.reasoning = loadReasoning(model.ref)
      applyTrigger()
      refreshMenu(true)
      syncComposerGenerating()
    } catch {} // Unknown trajectory or storage state: leave native routing untouched.
  }

  function loadReasoning(ref) {
    if (!ref) return ''
    try {
      const value = localStorage.getItem(reasoningKey(ref)) || ''
      return normalizeEffortForModel(value, modelByRef(ref))
    } catch { return '' }
  }
  function saveSelection(selection) {
    state.selected = selection
    const varUi = selectionVariantConfig(selection)
    if (varUi && selection?.providerId) {
      const { variantId } = parseVariantModelSlug(selection.model, varUi.variantSelector?.autoId)
      if (variantId) saveAdapterVariantLocal(selection.providerId, variantId)
    }
    if (selection && state.pendingReasoning !== null) {
      const chosen = normalizeEffortForModel(state.pendingReasoning, selection)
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
      if (selection) {
        localStorage.setItem(selectionKey(), selection.ref)
        localStorage.setItem(LAST_SELECTION_KEY, selection.ref)
      } else {
        localStorage.removeItem(selectionKey())
        localStorage.removeItem(LAST_SELECTION_KEY)
      }
    } catch {}
    syncUiStateToSidecar({
      conversationId: conversationId(),
      selectedRef: selection ? selection.ref : '',
      lastSelection: selection ? selection.ref : '',
    })
    applyTrigger()
    refreshMenu(true)
    syncComposerGenerating()
  }
  function setReasoning(value) {
    const normalized = state.selected
      ? normalizeEffortForModel(value, state.selected)
      : (Object.prototype.hasOwnProperty.call(EFFORT_CATALOG, String(value || '')) ? String(value || '') : '')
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
    syncUiStateToSidecar({ reasoningRef: state.selected.ref, reasoning: state.reasoning })
    applyTrigger()
    refreshMenu(true)
    syncComposerGenerating()
  }
  function clearSupplierSelection() {
    state.selected = null
    state.reasoning = ''
    state.pendingReasoning = null
    try {
      if (isLandingRoute()) localStorage.removeItem(selectionKey())
      else localStorage.setItem(selectionKey(), '') // Explicit native choice, including after restart.
      localStorage.removeItem(LAST_SELECTION_KEY)
    } catch {}
    syncUiStateToSidecar({ conversationId: conversationId(), selectedRef: '', lastSelection: '' })
    setTimeout(() => {
      applyTrigger()
      refreshMenu(true)
      syncComposerGenerating()
    }, 0)
  }
  function syncUiStateToSidecar(patch) {
    if (!patch || !ensureBindings()) return
    try { globalThis.__agySupplierBridge(JSON.stringify({ type: 'saveUiState', ...patch })) } catch {}
  }
  function syncHistoryToSidecar(convId, turns, immediate = false) {
    const clean = String(convId || '').trim()
    if (!/^[a-zA-Z0-9_-]{1,120}$/.test(clean)) return
    const prevTimer = state.historySyncTimers.get(clean)
    if (prevTimer) { clearTimeout(prevTimer); state.historySyncTimers.delete(clean) }
    const send = () => {
      state.historySyncTimers.delete(clean)
      if (!ensureBindings()) return
      try { globalThis.__agySupplierBridge(JSON.stringify({ type: 'saveHistory', conversationId: clean, turns })) } catch {}
    }
    if (immediate) send()
    else {
      const t = setTimeout(send, 400)
      t.unref?.()
      state.historySyncTimers.set(clean, t)
    }
  }
  function requestHistoryFromSidecar(convId = conversationId()) {
    const clean = String(convId || '').trim()
    if (!clean || isLandingRoute(clean) || !/^[a-zA-Z0-9_-]{1,120}$/.test(clean)) return
    if (state.hydratedConvs.has(clean) || !ensureBindings()) return
    state.hydratedConvs.add(clean)
    try { globalThis.__agySupplierBridge(JSON.stringify({ type: 'loadHistory', conversationId: clean })) } catch {}
  }
  function readHistoryIds(key = historyKey()) {
    try {
      const raw = localStorage.getItem(key)
      if (!raw || raw === '[]') return []
      const cached = state.historyIdsCache.get(key)
      if (cached && cached.raw === raw) return cached.ids
      const parsed = JSON.parse(raw)
      const ids = Array.isArray(parsed)
        ? parsed.filter(x => x && typeof x === 'object' && x.id).map(x => x.id)
        : []
      if (state.historyIdsCache.size > 50) state.historyIdsCache.clear()
      state.historyIdsCache.set(key, { raw, ids })
      return ids
    } catch { return [] }
  }
  function readHistory(key = historyKey()) {
    try {
      const value = JSON.parse(localStorage.getItem(key) || '[]')
      return Array.isArray(value) ? value.filter(x => x && typeof x === 'object') : []
    } catch { return [] }
  }
  function writeHistory(history, key = historyKey(), { syncDisk = true } = {}) {
    const compact = history.slice(-80).map(turn => {
      if (!turn || typeof turn !== 'object' || !Array.isArray(turn.images) || !turn.images.length) return turn
      const { images, ...rest } = turn
      return { ...rest, imageCount: images.length }
    })
    try {
      localStorage.setItem(key, JSON.stringify(compact))
    } catch {
      try { localStorage.setItem(key, JSON.stringify(compact.slice(-20))) } catch {}
    }
    if (syncDisk && String(key || '').startsWith('agySupplierHistory:')) {
      const convId = String(key).slice('agySupplierHistory:'.length)
      syncHistoryToSidecar(convId, compact, !compact.some(t => t.pending))
    }
  }
  const cleanExecutorEffort = raw => {
    const v = String(raw || '').trim()
    return EFFORT_ORDER.includes(v) ? v : ''
  }
  function applyUpgradeBannerVisibility() {
    const root = document.documentElement
    if (!root) return
    if (state.mixConfig?.hideUpgradeBanner) root.setAttribute('data-agy-hide-upgrade', 'true')
    else root.removeAttribute('data-agy-hide-upgrade')
  }
  function loadMixConfigLocal() {
    try {
      const parsed = JSON.parse(localStorage.getItem(MIX_KEY) || '{}')
      const mode = CHAT_TOOLS.some(t => t.value === parsed?.chatToolsMode) ? parsed.chatToolsMode : 'web_readonly'
      const exec = typeof parsed?.orchestratorExecutor === 'string' ? parsed.orchestratorExecutor.trim() : ''
      const execEffort = cleanExecutorEffort(parsed?.orchestratorExecutorReasoning)
      return {
        blindReviewMix: Boolean(parsed?.blindReviewMix),
        swarmMix: Boolean(parsed?.swarmMix),
        chatToolsMode: mode,
        ...(parsed?.hideUpgradeBanner === true ? { hideUpgradeBanner: true } : {}),
        ...(exec ? { orchestratorExecutor: exec } : {}),
        ...(execEffort ? { orchestratorExecutorReasoning: execEffort } : {}),
      }
    } catch {
      return { blindReviewMix: false, swarmMix: false, chatToolsMode: 'web_readonly' }
    }
  }
  function saveMixConfigLocal(cfg) {
    const mode = CHAT_TOOLS.some(t => t.value === cfg?.chatToolsMode) ? cfg.chatToolsMode : (state.mixConfig?.chatToolsMode || 'web_readonly')
    const hideUpgrade = typeof cfg?.hideUpgradeBanner === 'boolean'
      ? cfg.hideUpgradeBanner
      : Boolean(state.mixConfig?.hideUpgradeBanner)
    const exec = typeof cfg?.orchestratorExecutor === 'string'
      ? cfg.orchestratorExecutor.trim()
      : (typeof state.mixConfig?.orchestratorExecutor === 'string' ? state.mixConfig.orchestratorExecutor.trim() : '')
    const execEffort = typeof cfg?.orchestratorExecutorReasoning === 'string'
      ? cleanExecutorEffort(cfg.orchestratorExecutorReasoning)
      : cleanExecutorEffort(state.mixConfig?.orchestratorExecutorReasoning)
    const next = {
      blindReviewMix: Boolean(cfg?.blindReviewMix),
      swarmMix: Boolean(cfg?.swarmMix),
      chatToolsMode: mode,
      ...(hideUpgrade ? { hideUpgradeBanner: true } : {}),
      ...(exec ? { orchestratorExecutor: exec } : {}),
      ...(execEffort ? { orchestratorExecutorReasoning: execEffort } : {}),
    }
    state.mixConfig = next
    try { localStorage.setItem(MIX_KEY, JSON.stringify(next)) } catch {}
    applyUpgradeBannerVisibility()
    return next
  }
  function setOrchestratorExecutor(ref) {
    const clean = String(ref || '').trim()
    const model = clean ? modelByRef(clean) : null
    const nextEffort = clean ? normalizeEffortForModel(state.mixConfig?.orchestratorExecutorReasoning || '', model) : ''
    const next = saveMixConfigLocal({
      ...state.mixConfig,
      orchestratorExecutor: clean,
      orchestratorExecutorReasoning: nextEffort,
    })
    try {
      globalThis.__agySupplierBridge?.(JSON.stringify({
        type: 'setMixConfig',
        ...next,
        orchestratorExecutor: clean,
        orchestratorExecutorReasoning: nextEffort,
      }))
    } catch {}
    if (clean && model && effortsForModel(model).length > 0) {
      state.openSubmenu = { kind: 'executor' }
      refreshMenu(true)
      renderSubmenuPortal(document.querySelector('[data-agy-supplier-exec-trigger]'))
      return
    }
    closeSubmenuPortal()
    refreshMenu(true)
  }
  function setOrchestratorExecutorReasoning(effort) {
    const curExec = String(state.mixConfig?.orchestratorExecutor || '').trim()
    const model = curExec ? modelByRef(curExec) : null
    const cleanEffort = normalizeEffortForModel(effort, model)
    const next = saveMixConfigLocal({
      ...state.mixConfig,
      orchestratorExecutorReasoning: cleanEffort,
    })
    try {
      globalThis.__agySupplierBridge?.(JSON.stringify({
        type: 'setMixConfig',
        ...next,
        orchestratorExecutorReasoning: cleanEffort,
      }))
    } catch {}
    refreshMenu(true)
  }
  function toggleMixConfig(key) {
    if (key !== 'blindReviewMix' && key !== 'swarmMix' && key !== 'hideUpgradeBanner') return
    const nextVal = !state.mixConfig[key]
    const next = saveMixConfigLocal({ ...state.mixConfig, [key]: nextVal })
    const bridgePatch = key === 'hideUpgradeBanner'
      ? { ...next, hideUpgradeBanner: nextVal }
      : next
    try { globalThis.__agySupplierBridge?.(JSON.stringify({ type: 'setMixConfig', ...bridgePatch })) } catch {}
    applyTrigger()
    refreshMenu(true)
    syncComposerGenerating()
  }
  function setChatToolsMode(mode) {
    if (!CHAT_TOOLS.some(t => t.value === mode)) return
    const next = saveMixConfigLocal({ ...state.mixConfig, chatToolsMode: mode })
    try { globalThis.__agySupplierBridge?.(JSON.stringify({ type: 'setMixConfig', ...next })) } catch {}
    refreshMenu(true)
  }
  const uid = () => `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`

  const ICON_CODEX = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='black'%3E%3Cpath d='M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023l-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681zm1.097-2.365l2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5z'/%3E%3C/svg%3E")`
  const ICON_SPARK = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.85' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 3l1.9 5.6L19.5 10.5l-5.6 1.9L12 18l-1.9-5.6-5.6-1.9 5.6-1.9L12 3Z'/%3E%3C/svg%3E")`
  const ICON_CHECK = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.15' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 12.5l4.5 4.5L19 7.5'/%3E%3C/svg%3E")`
  const ICON_CHEVRON_RIGHT = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.1' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M9 6l6 6-6 6'/%3E%3C/svg%3E")`
  const ICON_SLIDERS = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.9' stroke-linecap='round'%3E%3Cpath d='M4 7h9M17 7h3M4 17h3M11 17h9'/%3E%3Ccircle cx='15' cy='7' r='2'/%3E%3Ccircle cx='9' cy='17' r='2'/%3E%3C/svg%3E")`

  function css() {
    if (document.getElementById('agy-supplier-style')) return
    const style = document.createElement('style')
    style.id = 'agy-supplier-style'
    style.textContent = `
      :root[data-agy-hide-upgrade="true"] [data-testid="model-selector-plan-footer"],:root[data-agy-hide-upgrade="true"] [data-testid="model-quota-plan-footer"],:root[data-agy-hide-upgrade="true"] [role="separator"]:has(+ [data-testid="model-selector-plan-footer"]),:root[data-agy-hide-upgrade="true"] [role="separator"]:has(+ [data-testid="model-quota-plan-footer"]){display:none!important}
      [data-agy-supplier-active="true"]{font-size:0!important;gap:0!important}
      [data-agy-supplier-active="true"] > *:not(.agy-supplier-selected-label){display:none!important}
      [data-agy-supplier-mix-on="true"]:not([data-agy-supplier-active="true"]){position:relative}
      [data-agy-supplier-mix-on="true"]:not([data-agy-supplier-active="true"])::after{content:'';position:absolute;top:2px;right:2px;width:6px;height:6px;border-radius:50%;background:#16a34a;border:1px solid var(--card,var(--background,#fff));pointer-events:none}
      .agy-supplier-selected-label{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:260px;font-size:13px!important;line-height:18px!important;font-weight:500}
      .agy-supplier-selected-label b{width:6px;height:6px;border-radius:50%;background:#16a34a;flex:none}
      .agy-supplier-selected-label[data-icon="openai"] b{width:14px;height:14px;border-radius:0;background-color:currentColor;opacity:.92;-webkit-mask-image:${ICON_CODEX};mask-image:${ICON_CODEX};-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;-webkit-mask-position:center;mask-position:center;-webkit-mask-size:contain;mask-size:contain}
      .agy-supplier-selected-label[data-icon="spark"] b{width:14px;height:14px;border-radius:0;background-color:currentColor;opacity:.85;-webkit-mask-image:${ICON_SPARK};mask-image:${ICON_SPARK};-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;-webkit-mask-position:center;mask-position:center;-webkit-mask-size:contain;mask-size:contain}
      .agy-supplier-selected-label span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .agy-supplier-selected-label span::after{content:attr(data-agy-label)}
      .agy-supplier-selected-label em{font-style:normal;font-weight:400;font-size:12px;color:var(--muted-foreground,#71717a);white-space:nowrap;flex:none}
      .agy-supplier-selected-label em:not([data-agy-effort]){display:none}
      .agy-supplier-selected-label em::after{content:attr(data-agy-effort)}
      .agy-supplier-chevron{display:inline-block;width:6px;height:6px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(45deg) translateY(-1.5px);opacity:.65;flex:none;margin-left:1px}
      [data-agy-supplier-menu]{border-top:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 12%,transparent));margin-top:4px;padding:6px 4px 4px;display:flex;flex-direction:column;gap:2px;min-height:0}
      [data-agy-supplier-menu][data-agy-supplier-scroll="self"]{overflow-y:auto;max-height:min(48vh,360px);overscroll-behavior:contain;flex:0 1 auto}
      [data-agy-variant-section]{display:flex;flex-direction:column;gap:1px;padding-bottom:3px;border-bottom:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 9%,transparent));margin-bottom:2px}
      [data-agy-variant-head]{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:1px 8px 4px;min-height:24px}
      [data-agy-variant-title]{font-size:11.5px;line-height:15px;font-weight:500;color:var(--muted-foreground,#71717a);white-space:nowrap;letter-spacing:.01em}
      [data-agy-variant-pills]{display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:999px;background:var(--muted,color-mix(in srgb,var(--foreground,#888) 7%,transparent));border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 10%,transparent));min-width:0}
      [data-agy-variant-pill]{appearance:none;border:0;background:transparent;color:var(--muted-foreground,#71717a);border-radius:999px;padding:2px 6px;font-size:10.5px;line-height:14px;font-weight:450;cursor:pointer;display:inline-flex;align-items:center;gap:3px;white-space:nowrap;font-variant-numeric:tabular-nums;transition:background-color .14s ease,color .14s ease,box-shadow .14s ease}
      [data-agy-variant-pill]:hover{color:var(--foreground,inherit)}
      [data-agy-variant-pill][data-active="true"]{background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 14%,transparent));color:var(--foreground,inherit);font-weight:500;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--foreground,#18181b) 12%,transparent)}
      .agy-variant-pct{font-size:10px;opacity:.85;font-weight:400}
      .agy-variant-pct[data-tone="warning"]{color:#f59e0b;opacity:1}
      .agy-variant-pct[data-tone="critical"]{color:#ef4444;opacity:1;font-weight:500}
      @media (prefers-color-scheme: light){
        .agy-variant-pct[data-tone="warning"]{color:#b45309}
        .agy-variant-pct[data-tone="critical"]{color:#dc2626}
      }
      body.theme-light .agy-variant-pct[data-tone="warning"],body.light-theme .agy-variant-pct[data-tone="warning"],body.vscode-light .agy-variant-pct[data-tone="warning"],:root[style*="color-scheme: light"] .agy-variant-pct[data-tone="warning"]{color:#b45309}
      body.theme-light .agy-variant-pct[data-tone="critical"],body.light-theme .agy-variant-pct[data-tone="critical"],body.vscode-light .agy-variant-pct[data-tone="critical"],:root[style*="color-scheme: light"] .agy-variant-pct[data-tone="critical"]{color:#dc2626}
      body.theme-light [data-agy-variant-pill][data-active="true"],body.light-theme [data-agy-variant-pill][data-active="true"],:root[style*="color-scheme: light"] [data-agy-variant-pill][data-active="true"]{background:var(--card,#ffffff);box-shadow:0 1px 2px rgba(0,0,0,.08),inset 0 0 0 1px rgba(10,10,12,.12)}
      [data-agy-supplier-collapsible="settings"]{border-top:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 9%,transparent));margin-top:3px;padding-top:3px;display:flex;flex-direction:column;gap:1px}
      [data-agy-supplier-collapsible][data-open="false"] > [data-agy-supplier-collapsible-body]{display:none!important}
      [data-agy-supplier-collapsible-body]{display:flex;flex-direction:column;gap:2px;padding-top:2px}
      .agy-sup-fold-btn{appearance:none;border:0;background:transparent;color:var(--muted-foreground,#71717a);width:100%;display:flex;align-items:center;justify-content:space-between;gap:8px;height:30px;padding:0 8px;border-radius:7px;cursor:pointer;font-size:12.5px;line-height:17px;text-align:left;transition:background-color .12s ease,color .12s ease}
      .agy-sup-fold-btn:hover{background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent));color:var(--foreground,inherit)}
      .agy-sup-fold-left{display:inline-flex;align-items:center;gap:8px;min-width:0;overflow:hidden}
      .agy-sup-fold-left span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .agy-sup-fold-right{display:inline-flex;align-items:center;gap:6px;flex:none;font-size:11px;color:var(--muted-foreground,#71717a);font-variant-numeric:tabular-nums}
      .agy-sup-fold-chev{width:12px;height:12px;flex:none;background-color:currentColor;opacity:.62;-webkit-mask-image:${ICON_CHEVRON_RIGHT};mask-image:${ICON_CHEVRON_RIGHT};-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;-webkit-mask-position:center;mask-position:center;-webkit-mask-size:contain;mask-size:contain;transition:transform .14s ease}
      [data-agy-supplier-collapsible][data-open="true"] > .agy-sup-fold-btn .agy-sup-fold-chev{transform:rotate(90deg)}
      .agy-sup-sliders-ico{width:14px;height:14px;flex:none;background-color:currentColor;opacity:.75;-webkit-mask-image:${ICON_SLIDERS};mask-image:${ICON_SLIDERS};-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;-webkit-mask-position:center;mask-position:center;-webkit-mask-size:contain;mask-size:contain}
      [data-agy-supplier-item][data-icon="openai"] .model::before{content:'';width:15px;height:15px;flex:none;background-color:currentColor;opacity:.88;-webkit-mask-image:${ICON_CODEX};mask-image:${ICON_CODEX};-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;-webkit-mask-position:center;mask-position:center;-webkit-mask-size:contain;mask-size:contain}
      [data-agy-supplier-item][data-icon="spark"] .model::before{content:'';width:14px;height:14px;flex:none;background-color:currentColor;opacity:.78;-webkit-mask-image:${ICON_SPARK};mask-image:${ICON_SPARK};-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;-webkit-mask-position:center;mask-position:center;-webkit-mask-size:contain;mask-size:contain}
      [data-agy-supplier-item][data-icon] .model{display:inline-flex;align-items:center;gap:8px}
      [data-agy-supplier-item] .tick[data-checked="true"]{display:inline-flex;align-items:center;justify-content:center}
      [data-agy-supplier-item] .tick[data-checked="true"]::before{content:'';width:13px;height:13px;background-color:currentColor;opacity:.9;-webkit-mask-image:${ICON_CHECK};mask-image:${ICON_CHECK};-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;-webkit-mask-position:center;mask-position:center;-webkit-mask-size:contain;mask-size:contain}
      [data-agy-supplier-generating="true"] [data-testid="send-button"],[data-agy-supplier-generating="true"] button[aria-label="Send message"],[data-agy-supplier-generating="true"] button[aria-label="发送消息"],[data-agy-supplier-generating="true"] button[aria-label="傳送訊息"],[data-agy-supplier-generating="true"] button[data-agy-original-aria-label="Send message"],[data-agy-supplier-override-send="true"] [data-testid="send-button"],[data-agy-supplier-override-send="true"] button[aria-label="Send message"],[data-agy-supplier-override-send="true"] button[aria-label="发送消息"],[data-agy-supplier-override-send="true"] button[aria-label="傳送訊息"],[data-agy-supplier-override-send="true"] button[data-agy-original-aria-label="Send message"],[data-agy-supplier-hidden-anchor="true"]{display:none!important;visibility:hidden!important;opacity:0!important;pointer-events:none!important}
      [data-agy-supplier-has-floating="true"]{position:relative}
      .agy-supplier-composer-stop[data-agy-supplier-floating="true"],.agy-supplier-composer-send[data-agy-supplier-floating="true"]{position:absolute;right:10px;bottom:10px;z-index:20}
      .agy-supplier-composer-stop,.agy-supplier-composer-send{position:relative;z-index:5;appearance:none;width:30px;height:30px;border-radius:999px;border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 20%,transparent));background:var(--foreground,#18181b);color:var(--background,#fff);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex:none;transition:opacity .15s ease,transform .12s ease}
      .agy-supplier-composer-stop:hover,.agy-supplier-composer-send:hover{opacity:.88}
      .agy-supplier-composer-stop:active,.agy-supplier-composer-send:active{transform:scale(.95)}
      .agy-supplier-composer-stop[disabled],.agy-supplier-composer-send[disabled]{opacity:.5;cursor:default}
      .agy-supplier-composer-stop span{display:block;width:10px;height:10px;border-radius:2px;background:currentColor}
      .agy-supplier-composer-send span{display:block;font-size:15px;line-height:1;font-weight:600}
      .agy-supplier-user{display:flex;flex-direction:column;align-items:flex-end;gap:4px}
      .agy-supplier-user-images{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;margin-bottom:4px}
      .agy-supplier-user-images img{max-width:160px;max-height:120px;border-radius:8px;border:1px solid var(--border,rgba(128,128,128,.22));object-fit:cover}
      .agy-supplier-user-actions{display:flex;gap:4px;opacity:0;transition:opacity .14s ease}
      .agy-supplier-user:hover .agy-supplier-user-actions,.agy-supplier-user:focus-within .agy-supplier-user-actions{opacity:1}
      .agy-supplier-task{list-style:none;margin-left:-1.1em}
      .agy-supplier-task input{margin-right:6px;vertical-align:middle;pointer-events:none}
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
      .agy-supplier-tools{margin:0;border:0;border-radius:0;background:transparent;overflow:visible}
      .agy-supplier-tools summary{cursor:pointer;list-style:none;display:inline-flex;align-items:center;gap:6px;min-height:28px;padding:2px 8px;margin-left:-8px;border-radius:8px;font-size:13px;line-height:19px;font-weight:400;color:var(--muted-foreground,#71717a);user-select:none;max-width:100%;transition:background-color .14s ease,color .14s ease}
      .agy-supplier-tools summary:hover{background:var(--muted,color-mix(in srgb,var(--foreground,#888) 7%,transparent));color:var(--foreground,inherit)}
      .agy-supplier-tools summary::-webkit-details-marker{display:none}
      .agy-supplier-tools summary::after{content:'';width:12px;height:12px;flex:none;background-color:currentColor;opacity:.62;-webkit-mask-image:${ICON_CHEVRON_RIGHT};mask-image:${ICON_CHEVRON_RIGHT};-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;-webkit-mask-position:center;mask-position:center;-webkit-mask-size:contain;mask-size:contain;transition:transform .14s ease}
      .agy-supplier-tools[open] summary::after{transform:rotate(90deg)}
      .agy-supplier-tools-list{margin:2px 0 6px 6px;padding:2px 0 4px 12px;border-left:1.5px solid var(--border,color-mix(in srgb,var(--foreground,#888) 16%,transparent));display:flex;flex-direction:column;gap:4px;font-size:12.5px;line-height:18px;color:var(--muted-foreground,#71717a)}
      .agy-supplier-tool-item{display:flex;align-items:center;gap:7px;min-width:0}
      .agy-supplier-tool-item span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .agy-supplier-tool-dot{width:5px;height:5px;border-radius:50%;flex:none;background:var(--muted-foreground,#71717a);opacity:.85}
      .agy-supplier-tool-dot[data-status="running"]{background:#f59e0b;animation:agySupplierBlink 1.2s ease-in-out infinite}
      .agy-supplier-tool-dot[data-status="ok"]{background:#10b981;opacity:.8}
      .agy-supplier-tool-dot[data-status="error"]{background:#ef4444;opacity:1}
      [data-agy-supplier-group]{padding:4px 8px 2px;font-size:11px;line-height:16px;font-weight:500;color:var(--muted-foreground,#71717a)}
      [data-agy-supplier-effort-row]{display:flex;flex-direction:column;gap:5px;padding:4px 8px 2px}
      [data-agy-supplier-effort-head]{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11px;line-height:16px;color:var(--muted-foreground,#71717a)}
      [data-agy-supplier-effort-head] span{font-size:12px;font-weight:500;color:var(--foreground,inherit)}
      [data-agy-supplier-effort-segment]{display:flex;flex-wrap:wrap;gap:2px;padding:2px;border-radius:7px;background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent))}
      [data-agy-supplier-effort]{flex:1 0 auto;min-width:30px;appearance:none;border:0;background:transparent;color:var(--muted-foreground,#71717a);border-radius:5px;padding:3px 6px;font-size:11px;line-height:15px;cursor:pointer;text-align:center;transition:color .15s ease,background-color .15s ease}
      [data-agy-supplier-effort]:hover{color:var(--foreground,inherit)}
      [data-agy-supplier-effort][data-active]{background:var(--card,var(--background,#fff));color:var(--foreground,inherit);font-weight:500;box-shadow:0 1px 2px rgba(0,0,0,.08)}
      [data-agy-supplier-effort-badge]{font-size:10.5px;line-height:16px;padding:0 5px;border-radius:4px;background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 10%,transparent));color:var(--muted-foreground,#71717a);flex:none}
      [data-agy-supplier-effort-host="true"]{display:inline-flex!important;align-items:center!important;gap:4px!important;max-width:100%!important;min-width:0!important}
      [data-agy-supplier-effort-host="true"] > [data-testid="model-selector-trigger"]{min-width:0!important;flex:1 1 auto!important}
      [data-agy-supplier-trigger-effort]{appearance:none;display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 8px;margin-left:2px;border-radius:999px;border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 18%,transparent));background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent));color:var(--muted-foreground,#71717a);font-size:11.5px;line-height:16px;cursor:pointer;white-space:nowrap;flex:none;transition:background-color .15s ease,color .15s ease}
      [data-agy-supplier-trigger-effort]:hover{background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 14%,transparent));color:var(--foreground,inherit)}
      [data-agy-supplier-effort-portal]{position:fixed;z-index:2147483641;pointer-events:auto!important;min-width:118px;padding:4px;border-radius:10px;border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 20%,transparent));background:var(--popover,var(--card,var(--background,#1c1f26)));color:var(--foreground,#e4e4e7);box-shadow:0 10px 28px rgba(0,0,0,.28);display:flex;flex-direction:column;gap:2px}
      [data-agy-supplier-effort-portal] [data-agy-supplier-effort]{text-align:left;padding:5px 9px;border-radius:6px;flex:none}
      [data-agy-supplier-provider],[data-agy-supplier-exec-trigger]{appearance:none;border:0;background:transparent;color:inherit;text-align:left;width:100%;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border-radius:7px;cursor:pointer;font-size:13px;line-height:18px;outline:none;transition:background-color .12s ease}
      [data-agy-supplier-provider]:hover,[data-agy-supplier-provider][data-open="true"],[data-agy-supplier-exec-trigger]:hover,[data-agy-supplier-exec-trigger][data-open="true"]{background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent));color:var(--foreground,inherit)}
      .agy-sup-prov-left{display:flex;align-items:center;gap:7px;min-width:0;flex:1}
      .agy-sup-prov-dot{width:6px;height:6px;border-radius:50%;background:#16a34a;flex:none}
      .agy-sup-prov-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
      .agy-sup-prov-right{display:flex;align-items:center;gap:6px;flex:none;font-size:11px;color:var(--muted-foreground,#71717a)}
      .agy-sup-prov-active{max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 6px;border-radius:999px;background:color-mix(in srgb,#16a34a 15%,transparent);color:var(--foreground,inherit)}
      [data-agy-supplier-portal]{position:fixed;z-index:2147483640;pointer-events:auto!important;min-width:215px;max-width:min(300px,82vw);max-height:min(62vh,380px);overflow-y:auto;padding:5px;border-radius:10px;border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 20%,transparent));background:var(--popover,var(--card,var(--background,#1c1f26)));color:var(--foreground,#e4e4e7);box-shadow:0 10px 28px rgba(0,0,0,.3);display:flex;flex-direction:column;gap:2px}
      .agy-sup-portal-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 8px 5px;font-size:11px;font-weight:600;color:var(--muted-foreground,#71717a);border-bottom:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 12%,transparent));margin-bottom:2px}
      .agy-sup-inline-effort{padding:5px 7px 6px;margin:2px 2px 4px;border-radius:7px;background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 7%,transparent));display:flex;flex-direction:column;gap:4px}
      .agy-sup-inline-effort-head{display:flex;align-items:center;justify-content:space-between;font-size:11px;color:var(--muted-foreground,#71717a)}
      [data-agy-supplier-exec-item]{appearance:none;border:0;background:transparent;color:inherit;text-align:left;width:100%;display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:7px;cursor:pointer;font-size:12.5px;line-height:17px}
      [data-agy-supplier-exec-item]:hover,[data-agy-supplier-exec-item][data-active="true"]{background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent))}
      [data-agy-supplier-suppress-native-check]{display:none!important}
      [data-agy-supplier-item]{appearance:none;border:0;background:transparent;color:inherit;text-align:left;width:100%;display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:7px;cursor:pointer;font-size:13px;line-height:18px;outline:none;transition:background-color .12s ease}
      [data-agy-supplier-item]:hover,[data-agy-supplier-item][data-active="true"]{background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent));color:var(--foreground,inherit)}
      [data-agy-supplier-item] .model,[data-agy-supplier-exec-item] .model{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      [data-agy-supplier-item] .tick,[data-agy-supplier-exec-item] .tick{width:14px;flex:none;text-align:center;color:var(--foreground,inherit);font-size:12px;font-weight:600}
      [data-agy-supplier-menu] :is(button):focus-visible{outline:2px solid var(--ring,color-mix(in srgb,var(--foreground,#888) 45%,transparent));outline-offset:1px}
      [data-agy-supplier-empty]{padding:8px;font-size:12px;color:var(--muted-foreground,#71717a);line-height:18px}
      [data-agy-supplier-hide-empty="true"]{display:none!important}
      [data-agy-supplier-thread]{width:min(100%,768px);margin:0 auto;display:flex;flex-direction:column;gap:12px;padding:16px 0 24px;flex-shrink:0}
      .agy-supplier-turn{width:100%;display:flex;flex-direction:column;gap:6px;padding-top:12px;flex-shrink:0}
      .agy-supplier-user>div:not(.agy-supplier-user-images):not(.agy-supplier-user-actions){max-width:min(82%,760px);border-radius:14px;padding:9px 13px;background:var(--secondary,rgba(128,128,128,.14));white-space:pre-wrap;word-break:break-word;font-size:14px;line-height:21px;user-select:text}
      .agy-supplier-assistant{max-width:min(100%,900px);display:flex;flex-direction:column;gap:4px}
      .agy-supplier-meta{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:var(--muted-foreground,#71717a);line-height:16px;opacity:.68;transition:opacity .15s ease;flex-wrap:wrap}
      .agy-supplier-turn:hover .agy-supplier-meta{opacity:1}
      .agy-supplier-body{padding:2px 2px 0;font-size:14px;line-height:1.68;overflow-wrap:anywhere;user-select:text}
      .agy-supplier-body[data-pending-status="true"]{font-size:13px;color:var(--muted-foreground,#71717a)}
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
      .agy-supplier-body a,.agy-supplier-body .agy-supplier-file-link{color:var(--primary,#2563eb);text-decoration:underline;cursor:pointer}
      .agy-supplier-body .agy-supplier-file-link{appearance:none!important;border:0!important;background:transparent!important;padding:0!important;margin:0!important;font:inherit!important;line-height:inherit!important;display:inline!important;text-align:left!important;word-break:break-all;box-shadow:none!important;user-select:none!important}
      .agy-supplier-actions{display:flex;gap:8px;align-items:center;min-height:18px;flex-wrap:wrap;opacity:.55;transition:opacity .15s ease}
      .agy-supplier-turn:hover .agy-supplier-actions,.agy-supplier-turn:focus-within .agy-supplier-actions{opacity:1}
      .agy-supplier-action{appearance:none;border:0;background:transparent;color:var(--muted-foreground,#71717a);cursor:pointer;font-size:11px;line-height:18px;border-radius:4px;padding:0 4px}
      .agy-supplier-action:hover{color:var(--foreground,inherit);background:var(--secondary,rgba(128,128,128,.12))}
      .agy-supplier-action[disabled]{opacity:.55;cursor:default}
      .agy-supplier-thinking{margin:0;border:0;border-radius:0;background:transparent;overflow:visible}
      .agy-supplier-thinking summary{cursor:pointer;list-style:none;display:inline-flex;align-items:center;gap:6px;min-height:28px;padding:2px 8px;margin-left:-8px;border-radius:8px;font-size:13px;line-height:19px;font-weight:400;color:var(--muted-foreground,#71717a);user-select:none;max-width:100%;transition:background-color .14s ease,color .14s ease}
      .agy-supplier-thinking summary:hover{background:var(--muted,color-mix(in srgb,var(--foreground,#888) 7%,transparent));color:var(--foreground,inherit)}
      .agy-supplier-thinking summary::-webkit-details-marker{display:none}
      .agy-supplier-thinking-label{display:inline-flex;align-items:center;gap:6px}
      .agy-supplier-thinking summary::after{content:'';width:12px;height:12px;flex:none;background-color:currentColor;opacity:.62;-webkit-mask-image:${ICON_CHEVRON_RIGHT};mask-image:${ICON_CHEVRON_RIGHT};-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;-webkit-mask-position:center;mask-position:center;-webkit-mask-size:contain;mask-size:contain;transition:transform .14s ease}
      .agy-supplier-thinking[open] summary::after{transform:rotate(90deg)}
      .agy-supplier-thinking .trace{margin:2px 0 6px 6px;padding:2px 0 4px 12px;border-left:1.5px solid var(--border,color-mix(in srgb,var(--foreground,#888) 16%,transparent));max-height:300px;overflow:auto;font-size:12.5px;line-height:1.6;overflow-wrap:anywhere;color:var(--muted-foreground,#71717a)}
      .agy-supplier-thinking .trace-md p{margin:0 0 .45em}
      .agy-supplier-thinking .trace-md p:last-child{margin-bottom:0}
      .agy-supplier-thinking .trace-md ul,.agy-supplier-thinking .trace-md ol{margin:.25em 0 .45em;padding-left:1.25em}
      .agy-supplier-thinking .trace-md ul{list-style:disc}
      .agy-supplier-thinking .trace-md ol{list-style:decimal}
      .agy-supplier-thinking .trace-md code{font-family:ui-monospace,Consolas,monospace;font-size:.9em;padding:.05em .28em;border-radius:3px;background:var(--muted,rgba(128,128,128,.14))}
      .agy-supplier-thinking .trace-foot{display:flex;justify-content:flex-end;padding-top:4px}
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

  function renderEffortPortal(anchorBtn) {
    document.querySelectorAll('[data-agy-supplier-effort-portal]').forEach(el => el.remove())
    const options = effortsForModel(state.selected)
    if (!state.effortPopoverOpen || !state.selected || !options.length) return
    const portal = document.createElement('div')
    portal.setAttribute('data-agy-supplier-effort-portal', 'true')
    portal.setAttribute('data-agy-ext-root', 'true')
    portal.setAttribute('translate', 'no')
    portal.setAttribute('role', 'menu')
    for (const option of options) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.setAttribute('role', 'menuitemradio')
      btn.setAttribute('data-agy-supplier-effort', option.value)
      if ((state.reasoning || '') === option.value) btn.setAttribute('data-active', 'true')
      btn.textContent = option.label
      if (option.hint) btn.title = option.hint
      portal.appendChild(btn)
    }
    document.body.appendChild(portal)
    const rect = anchorBtn?.getBoundingClientRect?.()
    if (rect && (rect.width > 0 || rect.height > 0)) {
      const top = Math.max(8, rect.top - (options.length * 30 + 16))
      const left = Math.max(8, Math.min((globalThis.innerWidth || 1200) - 140, rect.left))
      portal.style.left = `${left}px`
      portal.style.top = `${top}px`
    }
  }

  function applyTrigger() {
    const trigger = findTrigger()
    if (!trigger) return
    const selected = state.selected
    const mixOn = Boolean(state.mixConfig?.blindReviewMix || state.mixConfig?.swarmMix)
    let label = trigger.querySelector(':scope > .agy-supplier-selected-label')
    const parent = trigger.parentElement
    const existingEffortPill = parent?.querySelector?.('[data-agy-supplier-trigger-effort]')
    if (!selected) {
      trigger.removeAttribute('data-agy-supplier-active')
      parent?.removeAttribute?.('data-agy-supplier-effort-host')
      label?.remove()
      existingEffortPill?.remove()
      state.effortPopoverOpen = false
      renderEffortPortal(null)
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
      const dot = document.createElement('b')
      const nameSpan = document.createElement('span')
      const effortEl = document.createElement('em')
      const chevron = document.createElement('i')
      chevron.className = 'agy-supplier-chevron'
      chevron.setAttribute('aria-hidden', 'true')
      label.append(dot, nameSpan, effortEl, chevron)
      trigger.appendChild(label)
    }
    const varUi = selectionVariantConfig(selected)
    const selIcon = varUi?.icon || selected.ui?.icon || ''
    if (selIcon) label.setAttribute('data-icon', selIcon)
    else label.removeAttribute('data-icon')
    let conciseLabel = ''
    let variantTag = ''
    if (varUi) {
      const vs = varUi.variantSelector
      const { variantId, baseModel } = parseVariantModelSlug(selected.model, vs?.autoId)
      conciseLabel = formatCompactModelTitle(baseModel)
      variantTag = formatVariantBadge(variantId, vs)
    } else {
      conciseLabel = (selected.providerName && selected.model && selected.providerName.toLowerCase() === selected.model.toLowerCase())
        ? selected.model
        : selected.label
    }
    const labelSpan = label.querySelector('span')
    labelSpan.textContent = ''
    labelSpan.setAttribute('data-agy-label', conciseLabel)
    const effortEl = label.querySelector('em')
    if (effortEl) {
      effortEl.textContent = ''
      if (variantTag) effortEl.setAttribute('data-agy-effort', variantTag)
      else effortEl.removeAttribute('data-agy-effort')
    }
    const effortOptions = effortsForModel(selected)
    if (!effortOptions.length) {
      existingEffortPill?.remove()
      state.effortPopoverOpen = false
      renderEffortPortal(null)
      parent?.removeAttribute?.('data-agy-supplier-effort-host')
      trigger.setAttribute('aria-label', t("Select model, current: {0}{1}", selected.label, ''))
      trigger.setAttribute('title', t("外接模型：{0}", selected.label))
      return
    }
    if (parent) {
      parent.setAttribute('data-agy-supplier-effort-host', 'true')
      let pill = existingEffortPill
      if (!pill) {
        pill = document.createElement('button')
        pill.type = 'button'
        pill.setAttribute('data-agy-supplier-trigger-effort', 'true')
        pill.setAttribute('data-agy-ext-root', 'true')
        pill.setAttribute('translate', 'no')
        const idx = Array.prototype.indexOf.call(parent.children, trigger)
        parent.insertBefore(pill, idx >= 0 ? (parent.children[idx + 1] || null) : null)
      }
      const activeEffort = normalizeEffortForModel(state.reasoning, selected)
      pill.textContent = `${effortLabel(activeEffort)} ▾`
      pill.title = `${t("思考深度")} · ${t("点击切换思考深度")}`
      pill.setAttribute('aria-expanded', state.effortPopoverOpen ? 'true' : 'false')
    }
    const activeEffort = normalizeEffortForModel(state.reasoning, selected)
    trigger.setAttribute('aria-label', t("Select model, current: {0}{1}", selected.label, activeEffort ? t(", reasoning {0}", effortLabel(activeEffort)) : ''))
    trigger.setAttribute('title', t("外接模型：{0} · 思考深度：{1}", selected.label, effortLabel(activeEffort)))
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

  function findMenuMount(panel) {
    const nativeItem = [...panel.querySelectorAll('[role="menuitem"]:not([data-agy-supplier-item]), [role="menuitemradio"]:not([data-agy-supplier-item])')]
      .find(el => !el.closest?.('[data-agy-supplier-menu]'))
    for (let node = nativeItem?.parentElement; node && node !== panel; node = node.parentElement) {
      const cls = String(node.className || '')
      const ov = typeof getComputedStyle === 'function' ? getComputedStyle(node).overflowY : ''
      if (/\boverflow-(?:y-)?auto\b|\boverflow-(?:y-)?scroll\b/.test(cls) || ov === 'auto' || ov === 'scroll') {
        return { container: node, selfScroll: false }
      }
    }
    const scrollBox = [...panel.querySelectorAll('[data-radix-scroll-area-viewport], [class*="overflow-y-auto"], [class*="overflow-auto"]')]
      .find(el => !el.closest?.('[data-agy-supplier-menu]'))
    if (scrollBox) return { container: scrollBox, selfScroll: false }
    return { container: panel.querySelector('.flex.flex-col.flex-grow.min-h-0') || panel, selfScroll: true }
  }

  function closeSubmenuPortal() {
    if (state.submenuCloseTimer) { clearTimeout(state.submenuCloseTimer); state.submenuCloseTimer = null }
    state.openSubmenu = null
    document.querySelectorAll('[data-agy-supplier-portal]').forEach(el => el.remove())
  }

  function buildInlineEffortStrip(options, { activeValue, scope = '' } = {}) {
    if (!Array.isArray(options) || !options.length) return null
    const rawActive = activeValue !== undefined
      ? activeValue
      : (state.selected ? (state.reasoning || '') : (state.pendingReasoning ?? ''))
    const activeEffort = options.some(option => option.value === rawActive) ? rawActive : ''
    const wrap = document.createElement('div')
    wrap.className = 'agy-sup-inline-effort'
    wrap.setAttribute('data-agy-supplier-effort-row', '')
    wrap.title = t("部分模型不支持调节，会自动按默认处理")
    const head = document.createElement('div')
    head.className = 'agy-sup-inline-effort-head'
    const ttl = document.createElement('span')
    ttl.textContent = t("思考深度")
    head.appendChild(ttl)
    const cur = document.createElement('span')
    cur.textContent = effortLabel(activeEffort)
    head.appendChild(cur)
    wrap.appendChild(head)
    const seg = document.createElement('div')
    seg.setAttribute('data-agy-supplier-effort-segment', '')
    for (const option of options) {
      const button = document.createElement('button')
      button.type = 'button'
      button.setAttribute('data-agy-supplier-effort', option.value)
      if (scope) button.setAttribute('data-agy-supplier-effort-scope', scope)
      if (activeEffort === option.value) button.setAttribute('data-active', 'true')
      button.textContent = option.label
      if (option.hint) button.title = option.hint
      seg.appendChild(button)
    }
    wrap.appendChild(seg)
    return wrap
  }

  function renderSubmenuPortal(anchorEl) {
    document.querySelectorAll('[data-agy-supplier-portal]').forEach(el => el.remove())
    const panel = document.querySelector('[data-testid="model-selector-panel"]')
    if (!state.openSubmenu || !panel) {
      state.openSubmenu = null
      return
    }
    const portal = document.createElement('div')
    portal.setAttribute('data-agy-supplier-portal', 'true')
    portal.setAttribute('data-agy-ext-root', 'true')
    portal.setAttribute('translate', 'no')
    portal.setAttribute('role', 'menu')

    if (state.openSubmenu.kind === 'provider') {
      const provider = state.catalog.find(p => p.id === state.openSubmenu.id)
      if (!provider || !provider.models?.length) {
        state.openSubmenu = null
        return
      }
      const head = document.createElement('div')
      head.className = 'agy-sup-portal-head'
      const hTitle = document.createElement('span')
      hTitle.textContent = provider.name
      const hCount = document.createElement('span')
      hCount.textContent = t("{0} 个", provider.models.length)
      head.append(hTitle, hCount)
      portal.appendChild(head)

      let hasSelectedInProvider = false
      for (const model of provider.models) {
        const isActive = state.selected?.ref === model.ref
        if (isActive) hasSelectedInProvider = true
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
        const modelEffortOpts = effortsForModel(model)
        if (isActive && modelEffortOpts.length) {
          const badge = document.createElement('span')
          badge.setAttribute('data-agy-supplier-effort-badge', '')
          badge.textContent = effortLabel(normalizeEffortForModel(state.reasoning, model))
          button.appendChild(badge)
        }
        const tick = document.createElement('span')
        tick.className = 'tick'
        tick.setAttribute('aria-hidden', 'true')
        tick.textContent = isActive ? '✓' : ''
        button.appendChild(tick)
        portal.appendChild(button)
        if (isActive) {
          const strip = buildInlineEffortStrip(modelEffortOpts)
          if (strip) portal.appendChild(strip)
        }
      }
      if (!hasSelectedInProvider) {
        const strip = buildInlineEffortStrip(effortsForProvider(provider))
        if (strip) portal.appendChild(strip)
      }
    } else if (state.openSubmenu.kind === 'executor') {
      const head = document.createElement('div')
      head.className = 'agy-sup-portal-head'
      const hTitle = document.createElement('span')
      hTitle.textContent = t("默认执行模型")
      head.appendChild(hTitle)
      portal.appendChild(head)

      const curExec = String(state.mixConfig?.orchestratorExecutor || '')
      const curExecModel = curExec ? modelByRef(curExec) : null
      const curExecEffort = normalizeEffortForModel(state.mixConfig?.orchestratorExecutorReasoning || '', curExecModel)
      let hasSelectedExec = false
      const addExecItem = (ref, label, modelObj = null) => {
        const isActive = curExec === ref
        const b = document.createElement('button')
        b.type = 'button'
        b.setAttribute('role', 'menuitem')
        b.setAttribute('data-agy-supplier-exec-item', '')
        b.setAttribute('data-ref', ref)
        if (isActive) b.setAttribute('data-active', 'true')
        const s = document.createElement('span')
        s.className = 'model'
        s.textContent = label
        b.appendChild(s)
        const effortOpts = modelObj ? effortsForModel(modelObj) : []
        if (isActive && ref && effortOpts.length) {
          hasSelectedExec = true
          const badge = document.createElement('span')
          badge.setAttribute('data-agy-supplier-effort-badge', '')
          badge.textContent = effortLabel(curExecEffort)
          b.appendChild(badge)
        }
        const tick = document.createElement('span')
        tick.className = 'tick'
        tick.textContent = isActive ? '✓' : ''
        b.appendChild(tick)
        portal.appendChild(b)
        if (isActive && ref && effortOpts.length) {
          const strip = buildInlineEffortStrip(effortOpts, { activeValue: curExecEffort, scope: 'executor' })
          if (strip) portal.appendChild(strip)
        }
      }
      addExecItem('', t("关闭（手动调用）"))
      for (const p of state.catalog) {
        if (!p.models?.length || p.protocol === 'stdio-adapter' || p.excludeFromAutoMix === true) continue
        const grp = document.createElement('div')
        grp.setAttribute('data-agy-supplier-group', '')
        grp.textContent = p.name
        portal.appendChild(grp)
        for (const m of p.models) addExecItem(m.ref, m.model, m)
      }
      if (!hasSelectedExec && !curExec) {
        const unionOpts = effortsForModels(allModels())
        const strip = buildInlineEffortStrip(unionOpts, { activeValue: curExecEffort, scope: 'executor' })
        if (strip) portal.appendChild(strip)
      }
    }

    document.body.appendChild(portal)
    const pRect = panel.getBoundingClientRect?.()
    const aRect = anchorEl?.getBoundingClientRect?.()
    if (pRect && (pRect.width > 0 || pRect.height > 0)) {
      const vw = globalThis.innerWidth || 1200
      const vh = globalThis.innerHeight || 800
      const left = pRect.right + 230 <= vw ? pRect.right + 6 : Math.max(8, pRect.left - 226)
      const anchorTop = aRect && aRect.height > 0 ? aRect.top : pRect.top
      const top = Math.max(8, Math.min(vh - 280, anchorTop - 6))
      portal.style.left = `${left}px`
      portal.style.top = `${top}px`
    }
  }

  function refreshMenu(force = false) {
    const panel = document.querySelector('[data-testid="model-selector-panel"]')
    if (!panel) {
      if (state.openSubmenu) closeSubmenuPortal()
      return
    }
    const { container: scroll, selfScroll } = findMenuMount(panel)
    let section = panel.querySelector('[data-agy-supplier-menu]')
    const activeEffort = state.selected ? (state.reasoning || '') : (state.pendingReasoning ?? '')
    const openKey = state.openSubmenu ? `${state.openSubmenu.kind}:${state.openSubmenu.id || ''}` : ''
    const variantProviders = state.catalog.filter(p => hasVariantSelector(p) && p.models?.length)
    const submenuProviders = state.catalog.filter(p => !hasVariantSelector(p) && p.models?.length)
    const quotasByProvider = new Map()
    const quotaSigParts = []
    for (const vp of variantProviders) {
      const q = readLiveVariantQuotas(vp.ui?.variantSelector?.quotaGlobalKey)
      quotasByProvider.set(vp.id, q)
      quotaSigParts.push(`${vp.id}:${Object.entries(q).map(([k, v]) => `${k}=${v.h5 ?? '-'}/${v.w7 ?? '-'}`).join(',')}`)
    }
    const signature = JSON.stringify([state.catalog, state.selected?.ref || '', activeEffort, state.pendingReasoning, state.mixConfig, openKey, state.adapterVariants, state.uiFold, quotaSigParts.join('|')])
    if (section && section.parentElement !== scroll) {
      scroll.appendChild(section)
    }
    if (section) {
      section.setAttribute('data-agy-supplier-scroll', selfScroll ? 'self' : 'host')
    }
    if (section && !force && section.getAttribute('data-signature') === signature) return
    if (!section) {
      section = document.createElement('div')
      section.setAttribute('data-agy-supplier-menu', '')
      section.setAttribute('data-agy-ext-root', 'true')
      section.setAttribute('translate', 'no')
      section.setAttribute('data-agy-supplier-scroll', selfScroll ? 'self' : 'host')
      scroll.appendChild(section)
    }
    section.setAttribute('data-signature', signature)
    section.replaceChildren()
    const heading = document.createElement('div')
    heading.setAttribute('data-agy-supplier-heading', '')
    const title = document.createElement('span')
    title.textContent = t("外接模型")
    const count = document.createElement('small')
    count.textContent = t("{0} 个", allModels().length)
    heading.append(title, count)
    section.appendChild(heading)

    if (!variantProviders.length && !submenuProviders.length) {
      const empty = document.createElement('div')
      empty.setAttribute('data-agy-supplier-empty', '')
      empty.textContent = t("暂无外接模型，请先在 Powertools → 高级功能中添加，或编辑 ~/.gemini/antigravity/plugin_data/agy-supplier-models/config.json。")
      section.appendChild(empty)
    } else {
      for (const provider of variantProviders) {
        const vs = provider.ui.variantSelector
        const autoId = String(vs.autoId || 'auto').toLowerCase()
        const quotas = quotasByProvider.get(provider.id) || {}
        const varOrder = []
        const varSet = new Set()
        const baseOrder = []
        const baseSet = new Set()
        const byPair = new Map()
        for (const m of provider.models) {
          const { variantId, baseModel } = parseVariantModelSlug(m.model, autoId)
          if (!varSet.has(variantId)) { varSet.add(variantId); varOrder.push(variantId) }
          if (!baseSet.has(baseModel)) { baseSet.add(baseModel); baseOrder.push(baseModel) }
          byPair.set(`${variantId}/${baseModel}`, m)
        }
        const savedVar = state.adapterVariants?.[provider.id]
        const activeVar = varSet.has(savedVar) ? savedVar : (varOrder[0] || autoId)
        if (activeVar && activeVar !== savedVar) {
          state.adapterVariants = { ...(state.adapterVariants || {}), [provider.id]: activeVar }
        }
        const secWrap = document.createElement('div')
        secWrap.setAttribute('data-agy-variant-section', provider.id)
        const head = document.createElement('div')
        head.setAttribute('data-agy-variant-head', '')
        const titleEl = document.createElement('span')
        titleEl.setAttribute('data-agy-variant-title', '')
        titleEl.textContent = provider.ui?.shortTitle || provider.name
        titleEl.title = provider.name
        const pills = document.createElement('div')
        pills.setAttribute('data-agy-variant-pills', '')
        for (const vid of varOrder) {
          const btn = document.createElement('button')
          btn.type = 'button'
          btn.setAttribute('data-agy-variant-pill', vid)
          btn.setAttribute('data-provider-id', provider.id)
          if (vid === activeVar) btn.setAttribute('data-active', 'true')
          const q = quotas[vid]
          const shortTxt = document.createElement('span')
          shortTxt.textContent = formatVariantPillShort(vid, vs)
          btn.appendChild(shortTxt)
          if (vid !== autoId && q && typeof q.h5 === 'number') {
            const pctEl = document.createElement('span')
            pctEl.className = 'agy-variant-pct'
            pctEl.setAttribute('data-tone', quotaTone(q.h5))
            pctEl.textContent = `${q.h5}%`
            btn.appendChild(pctEl)
          }
          if (vid === autoId) {
            btn.title = t(vs.autoTooltip || "自动均衡选号：优先空闲且 5h/周余量最高账号，遇限流自动切换")
          } else if (q) {
            const parts = [q.label]
            if (typeof q.h5 === 'number') parts.push(`5h ${q.h5}%`)
            if (typeof q.w7 === 'number') parts.push(`7d ${q.w7}%`)
            btn.title = parts.join(' · ')
          } else {
            btn.title = formatVariantBadge(vid, vs)
          }
          pills.appendChild(btn)
        }
        head.append(titleEl, pills)
        secWrap.appendChild(head)
        for (const baseModel of baseOrder) {
          const entry = byPair.get(`${activeVar}/${baseModel}`) || byPair.get(`${varOrder[0]}/${baseModel}`)
          if (!entry) continue
          const isActive = state.selected?.ref === entry.ref
          const button = document.createElement('button')
          button.type = 'button'
          button.setAttribute('role', 'menuitem')
          button.setAttribute('data-agy-supplier-item', '')
          button.setAttribute('data-agy-variant-item', provider.id)
          button.setAttribute('data-icon', provider.ui?.icon || 'spark')
          button.setAttribute('data-ref', entry.ref)
          if (isActive) button.setAttribute('data-active', 'true')
          const text = document.createElement('span')
          text.className = 'model'
          text.textContent = formatCompactModelTitle(baseModel)
          text.title = `${entry.label}${quotas[activeVar]?.h5 != null ? ` · 5h ${quotas[activeVar].h5}%` : ''}`
          button.appendChild(text)
          const modelEffortOpts = effortsForModel(entry)
          if (isActive && modelEffortOpts.length && state.reasoning) {
            const badge = document.createElement('span')
            badge.setAttribute('data-agy-supplier-effort-badge', '')
            badge.textContent = effortLabel(normalizeEffortForModel(state.reasoning, entry))
            button.appendChild(badge)
          }
          const tick = document.createElement('span')
          tick.className = 'tick'
          tick.setAttribute('aria-hidden', 'true')
          if (isActive) tick.setAttribute('data-checked', 'true')
          button.appendChild(tick)
          secWrap.appendChild(button)
        }
        section.appendChild(secWrap)
      }

      for (const provider of submenuProviders) {
        if (!provider.models?.length) continue
        const isProvSelected = state.selected?.providerId === provider.id
        const isOpen = state.openSubmenu?.kind === 'provider' && state.openSubmenu.id === provider.id
        const row = document.createElement('button')
        row.type = 'button'
        row.setAttribute('role', 'menuitem')
        row.setAttribute('data-agy-supplier-provider', provider.id)
        if (isOpen) row.setAttribute('data-open', 'true')
        const left = document.createElement('span')
        left.className = 'agy-sup-prov-left'
        if (isProvSelected) {
          const dot = document.createElement('span')
          dot.className = 'agy-sup-prov-dot'
          left.appendChild(dot)
        }
        const name = document.createElement('span')
        name.className = 'agy-sup-prov-name'
        name.textContent = provider.name
        left.appendChild(name)

        const right = document.createElement('span')
        right.className = 'agy-sup-prov-right'
        if (isProvSelected && state.selected?.model) {
          const activePill = document.createElement('span')
          activePill.className = 'agy-sup-prov-active'
          activePill.textContent = state.selected.model
          right.appendChild(activePill)
        } else {
          const num = document.createElement('span')
          num.textContent = String(provider.models.length)
          right.appendChild(num)
        }
        const arrow = document.createElement('span')
        arrow.textContent = '▸'
        right.appendChild(arrow)
        row.append(left, right)
        section.appendChild(row)
      }
    }

    const execBtn = document.createElement('button')
    execBtn.type = 'button'
    execBtn.setAttribute('role', 'menuitem')
    execBtn.setAttribute('data-agy-supplier-exec-trigger', 'true')
    if (state.openSubmenu?.kind === 'executor') execBtn.setAttribute('data-open', 'true')
    const execLeft = document.createElement('span')
    execLeft.className = 'agy-sup-prov-left'
    const execTitle = document.createElement('span')
    execTitle.className = 'agy-sup-prov-name'
    execTitle.textContent = t("外接执行")
    execLeft.appendChild(execTitle)
    const execRight = document.createElement('span')
    execRight.className = 'agy-sup-prov-right'
    const execCurRef = String(state.mixConfig?.orchestratorExecutor || '')
    const execCurModel = execCurRef ? modelByRef(execCurRef) : null
    const execCurEffort = normalizeEffortForModel(state.mixConfig?.orchestratorExecutorReasoning || '', execCurModel)
    const execVal = document.createElement('span')
    execVal.className = execCurModel ? 'agy-sup-prov-active' : ''
    execVal.textContent = execCurModel ? execCurModel.model : t("关闭（手动调用）")
    execRight.appendChild(execVal)
    if (execCurModel && effortsForModel(execCurModel).length && execCurEffort) {
      const execEffortBadge = document.createElement('span')
      execEffortBadge.setAttribute('data-agy-supplier-effort-badge', '')
      execEffortBadge.textContent = effortLabel(execCurEffort)
      execRight.appendChild(execEffortBadge)
    }
    const execArrow = document.createElement('span')
    execArrow.textContent = '▸'
    execRight.appendChild(execArrow)
    execBtn.append(execLeft, execRight)
    section.appendChild(execBtn)

    const settingsOpen = Boolean(state.uiFold?.settings)
    const settingsWrap = document.createElement('div')
    settingsWrap.setAttribute('data-agy-supplier-collapsible', 'settings')
    settingsWrap.setAttribute('data-open', settingsOpen ? 'true' : 'false')
    const settingsBtn = document.createElement('button')
    settingsBtn.type = 'button'
    settingsBtn.className = 'agy-sup-fold-btn'
    settingsBtn.setAttribute('data-agy-supplier-toggle-settings', '')
    settingsBtn.setAttribute('aria-expanded', settingsOpen ? 'true' : 'false')
    const sLeft = document.createElement('span')
    sLeft.className = 'agy-sup-fold-left'
    const sIco = document.createElement('i')
    sIco.className = 'agy-sup-sliders-ico'
    sIco.setAttribute('aria-hidden', 'true')
    const sLabel = document.createElement('span')
    sLabel.textContent = t("协作与权限")
    sLeft.append(sIco, sLabel)
    const sRight = document.createElement('span')
    sRight.className = 'agy-sup-fold-right'
    const sSum = document.createElement('span')
    sSum.textContent = summarizeSettings()
    const sChev = document.createElement('i')
    sChev.className = 'agy-sup-fold-chev'
    sChev.setAttribute('aria-hidden', 'true')
    sRight.append(sSum, sChev)
    settingsBtn.append(sLeft, sRight)
    settingsWrap.appendChild(settingsBtn)

    const settingsBody = document.createElement('div')
    settingsBody.setAttribute('data-agy-supplier-collapsible-body', '')
    const mixBox = document.createElement('div')
    mixBox.setAttribute('data-agy-supplier-mix-box', '')
    const toolsRow = document.createElement('div')
    toolsRow.setAttribute('data-agy-supplier-tools-row', '')
    const toolsLabel = document.createElement('span')
    toolsLabel.textContent = t("操作权限")
    const toolsSeg = document.createElement('div')
    toolsSeg.setAttribute('data-agy-supplier-tools-seg', '')
    const curToolsMode = state.mixConfig?.chatToolsMode || 'web_readonly'
    for (const opt of CHAT_TOOLS) {
      const tb = document.createElement('button')
      tb.type = 'button'
      tb.setAttribute('data-agy-supplier-chat-tools', opt.value)
      if (curToolsMode === opt.value) tb.setAttribute('data-active', 'true')
      tb.textContent = opt.label
      if (opt.hint) tb.title = opt.hint
      toolsSeg.appendChild(tb)
    }
    toolsRow.append(toolsLabel, toolsSeg)
    mixBox.appendChild(toolsRow)

    const mixItems = [
      { key: 'blindReviewMix', title: t("交叉复核"), note: t("复杂任务自动找其他模型一起把关") },
      { key: 'swarmMix', title: t("蜂群协作"), note: t("开蜂群时自动让外接模型参与分工") },
      { key: 'hideUpgradeBanner', title: t("隐藏升级推广栏"), note: t("隐藏模型选择器与用量面板底部的升级提示") },
    ]
    for (const item of mixItems) {
      const checked = Boolean(state.mixConfig?.[item.key])
      const row = document.createElement('div')
      row.className = 'agy-sup-mix-row'
      row.setAttribute('data-agy-supplier-mix-row', item.key)
      const copy = document.createElement('div')
      copy.className = 'agy-sup-mix-copy'
      const titleEl = document.createElement('div')
      titleEl.className = 'agy-sup-mix-title'
      titleEl.textContent = item.title
      const noteEl = document.createElement('div')
      noteEl.className = 'agy-sup-mix-note'
      noteEl.textContent = item.note
      copy.append(titleEl, noteEl)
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
    const remoteCtx = detectRemoteSshContext()
    if (remoteCtx.isRemote && remoteCtx.remoteHost) {
      const sshNote = document.createElement('div')
      sshNote.setAttribute('data-agy-supplier-ssh-note', 'true')
      sshNote.className = 'agy-sup-mix-note'
      sshNote.style.padding = '2px 8px 0'
      sshNote.textContent = t("SSH 远端 ({0})：设置保存在本机，请在右侧控制台一键同步", remoteCtx.remoteHost)
      mixBox.appendChild(sshNote)
    }
    settingsBody.appendChild(mixBox)
    settingsWrap.appendChild(settingsBody)
    section.appendChild(settingsWrap)
  }

  function closeMenu() {
    const trigger = findTrigger()
    if (trigger?.getAttribute('aria-expanded') === 'true' || trigger?.getAttribute('data-state') === 'open') {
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

  function formatInlineLabel(raw) {
    return escapeHtml(raw)
      .replace(/\*\*\*([^*\n]+)\*\*\*/g, '<strong><em>$1</em></strong>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
      .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
  }

  function normalizeLinkTarget(raw) {
    const trimmed = String(raw || '').trim()
    if (/^https?:\/\//i.test(trimmed)) return /\s/.test(trimmed) ? '' : trimmed
    if (/^file:\/\//i.test(trimmed)) return trimmed
    if (/^[A-Za-z]:[/\\]/.test(trimmed)) return `file:///${trimmed.replace(/\\/g, '/')}`
    if (/^\/[^/\s]/.test(trimmed)) return `file://${trimmed}`
    return ''
  }

  function buildLinkHtml(labelHtml, url) {
    if (/^file:\/\//i.test(url)) {
      return `<button type="button" class="agy-supplier-file-link" data-agy-supplier-file-link="${escapeHtml(url)}" title="${escapeHtml(url)}">${labelHtml}</button>`
    }
    return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" data-agy-supplier-ext-link="true">${labelHtml}</a>`
  }

  function trimTrailingUrlPunct(rawUrl) {
    let url = rawUrl
    let trailing = ''
    while (url.length > 0) {
      const last = url[url.length - 1]
      if (/[.,;:!?。，；！？、'"》）】]/.test(last)) {
        trailing = last + trailing
        url = url.slice(0, -1)
        continue
      }
      if (last === ')' && (url.split('(').length - 1) < (url.split(')').length - 1)) {
        trailing = last + trailing
        url = url.slice(0, -1)
        continue
      }
      break
    }
    return [url, trailing]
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
    work = work.replace(/\[([^\]\n]+)\]\(([^()\n]*(?:\([^()\n]*\)[^()\n]*)*)\)/g, (full, label, rawTarget) => {
      const url = normalizeLinkTarget(rawTarget)
      if (!url) return full
      return hold(buildLinkHtml(formatInlineLabel(label), url))
    })
    work = work.replace(/(^|[\s(>：:，,;；、【「『（])((?:https?:\/\/|file:\/\/\/)[^\s<>"'`\x00]+)/gi, (full, prefix, rawUrl, offset, src) => {
      // Do not turn an unclosed Markdown link `[label](url` into a premature link mid-stream.
      if (prefix === '(' && offset > 0 && src[offset - 1] === ']') return full
      const [cleanUrl, trailing] = trimTrailingUrlPunct(rawUrl)
      if (!cleanUrl || /^(?:https?:\/\/|file:\/\/\/)$/i.test(cleanUrl)) return full
      return `${prefix}${hold(buildLinkHtml(escapeHtml(cleanUrl), cleanUrl))}${trailing}`
    })
    work = formatInlineLabel(work)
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
        const task = bullet[1].match(/^\[([ xX])\]\s+(.+)$/)
        if (task) {
          const checked = task[1].toLowerCase() === 'x' ? ' checked' : ''
          html.push(`<li class="agy-supplier-task"><input type="checkbox" disabled${checked}>${inlineMarkdown(task[2])}</li>`)
        } else {
          html.push(`<li>${inlineMarkdown(bullet[1])}</li>`)
        }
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
      const scrollH = c.scrollHeight || 0
      if (!clientH || scrollH <= clientH + 4) continue
      // Only check the primary scrollable container (viewport) so outer wrappers
      // with minor overflow don't falsely trigger auto-scroll when user scrolled up.
      return scrollH - c.scrollTop - clientH <= threshold
    }
    return true
  }

  function scrollConversationToBottom() {
    for (const c of getScrollContainers()) {
      c.scrollTop = c.scrollHeight
    }
  }

  function refreshNativeTurnCount(convId = conversationId()) {
    if (!convId || convId === '/' || state.nativeCountInflight.has(convId)) return
    const service = nativeService()
    if (typeof service?.getCascadeTrajectory !== 'function') return
    state.nativeCountInflight.add(convId)
    void service.getCascadeTrajectory({ cascadeId: convId })
      .then(res => {
        const flags = dialogFromSteps(res?.trajectory?.steps).map(m => m.role === 'user')
        const prev = state.nativeCountCache.get(convId)
        if (flags.length > 0 && (!prev || prev.length !== flags.length)) {
          state.nativeCountCache.set(convId, flags)
          if (convId === conversationId()) syncTurns()
        }
      })
      .catch(() => {})
      .finally(() => { state.nativeCountInflight.delete(convId) })
  }

  function formatToolStepText(item) {
    const rawName = String(item?.name || 'tool')
    const baseName = p => String(p || '').replace(/^["']|["']$/g, '').split(/[\\/]/).filter(Boolean).pop() || String(p || '')
    const args = item?.args && typeof item.args === 'object' ? item.args : {}
    const labels = {
      read_file: '读取文件',
      edit_file: '编辑文件',
      apply_patch: '编辑文件',
      write_file: '写入文件',
      delete_file: '删除文件',
      list_dir: '浏览目录',
      find_files: '查找文件',
      search_files: '搜索代码',
      run_command: '运行命令',
      exec_command: '运行命令',
      web_search: '联网搜索',
      web_fetch: '抓取网页',
    }
    const verb = labels[rawName] || rawName
    let target = ''
    if (args.path) target = baseName(args.path)
    else if (args.query) target = String(args.query).slice(0, 48)
    else if (args.url) target = String(args.url).replace(/^https?:\/\//i, '').slice(0, 48)
    else if (args.pattern) target = String(args.pattern).slice(0, 42)
    else if (args.command) target = String(args.command).replace(/\s+/g, ' ').slice(0, 52)
    const sum = item?.summary ? diagnostic(item.summary) : ''
    const dedupSum = sum && target && sum.toLowerCase() === target.toLowerCase() ? '' : sum
    return `${verb}${target ? ` · ${target}` : ''}${dedupSum ? ` — ${dedupSum}` : ''}`
  }

  function finalizePendingTools(tools, finalStatus = 'ok') {
    if (!Array.isArray(tools) || !tools.length) return tools
    return tools.map(item => (item?.status === 'running' ? { ...item, status: finalStatus } : item))
  }

  function buildThinkingDetails(turnId, traceText, thinkMs = 0) {
    const details = document.createElement('details')
    details.className = 'agy-supplier-thinking'
    const summary = document.createElement('summary')
    const sLabel = document.createElement('span')
    sLabel.className = 'agy-supplier-thinking-label'
    sLabel.textContent = thinkMs >= 500
      ? t("思考过程 · {0} · {1} 字", formatSeconds(thinkMs), String(traceText).length)
      : t("思考过程 · {0} 字", String(traceText).length)
    summary.appendChild(sLabel)
    const trace = document.createElement('div')
    trace.className = 'trace'
    const md = document.createElement('div')
    md.className = 'trace-md'
    md.innerHTML = renderMarkdown(traceText)
    const foot = document.createElement('div')
    foot.className = 'trace-foot'
    const copyTrace = document.createElement('button')
    copyTrace.type = 'button'
    copyTrace.className = 'agy-supplier-action'
    copyTrace.setAttribute('data-agy-supplier-copy-trace', turnId)
    copyTrace.textContent = t("复制思考")
    foot.appendChild(copyTrace)
    trace.append(md, foot)
    details.append(summary, trace)
    return details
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
    if (Array.isArray(turn.images) && turn.images.length) {
      const imgWrap = document.createElement('div')
      imgWrap.className = 'agy-supplier-user-images'
      for (const src of turn.images) {
        if (typeof src !== 'string' || !src.startsWith('data:image/')) continue
        const img = document.createElement('img')
        img.setAttribute('src', src)
        img.setAttribute('alt', '')
        imgWrap.appendChild(img)
      }
      if (imgWrap.children.length) user.appendChild(imgWrap)
    } else if (turn.imageCount > 0) {
      const tagImg = document.createElement('div')
      tagImg.className = 'agy-supplier-effort-note'
      tagImg.textContent = turn.imageCount > 1 ? `${t("[图片]")} ×${turn.imageCount}` : t("[图片]")
      user.appendChild(tagImg)
    }
    if (turn.prompt) {
      const bubble = document.createElement('div')
      bubble.textContent = turn.prompt
      user.appendChild(bubble)
      const uActions = document.createElement('div')
      uActions.className = 'agy-supplier-user-actions'
      const copyUser = document.createElement('button')
      copyUser.type = 'button'
      copyUser.className = 'agy-supplier-action'
      copyUser.setAttribute('data-agy-supplier-copy-user', turn.id)
      copyUser.textContent = t("复制")
      uActions.appendChild(copyUser)
      user.appendChild(uActions)
    }
    const assistant = document.createElement('div')
    assistant.className = 'agy-supplier-assistant'
    const meta = document.createElement('div')
    meta.className = 'agy-supplier-meta'
    const fullTime = new Date(turn.at || Date.now()).toLocaleTimeString(locale === 'vi' ? 'vi-VN' : locale, { hour: '2-digit', minute: '2-digit' })
    const tipParts = [turn.label, fullTime]
    if (turn.effort) tipParts.push(t("· 思考：{0}", effortLabel(turn.effort)))
    meta.title = tipParts.filter(Boolean).join(' ')
    const name = document.createElement('span')
    name.textContent = turn.label
    meta.appendChild(name)
    if (!turn.pending && turn.durationMs >= 200) {
      const dur = document.createElement('span')
      dur.className = 'agy-supplier-effort-note'
      dur.textContent = `· ${formatSeconds(turn.durationMs)}`
      meta.appendChild(dur)
    }
    if (turn.stopped) {
      const stopped = document.createElement('span')
      stopped.className = 'agy-supplier-effort-note'
      stopped.textContent = t("· 已停止")
      meta.appendChild(stopped)
    }
    let details = null
    if (turn.trace && String(turn.trace).trim()) {
      details = buildThinkingDetails(turn.id, turn.trace, turn.thinkMs || 0)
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
        txt.textContent = formatToolStepText(item)
        txt.title = `${item.name}${item.summary ? ` → ${item.summary}` : ''}`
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
      body.setAttribute('data-pending-status', 'true')
      body.textContent = t("正在执行 {0}…", runningTool.name)
    } else if (turn.pending && turn.trace) {
      body.setAttribute('data-pending-status', 'true')
      body.textContent = t("正在思考…")
    } else {
      if (turn.pending) body.setAttribute('data-pending-status', 'true')
      body.textContent = turn.pending ? t("连接中…") : (turn.stopped ? t("已停止") : '')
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

  function activePendingForConversation(convId = conversationId()) {
    let found = ''
    for (const id of state.pending) {
      if ((state.requestConversations.get(id) || conversationId()) === convId) found = id
    }
    return found
  }

  function findSendButton(composer) {
    if (!composer) return null
    const explicit = composer.querySelector('[data-testid="send-button"]')
    if (explicit && (isButtonVisible(explicit) || explicit.hasAttribute('data-agy-supplier-hidden-anchor'))) return explicit
    for (const btn of composer.querySelectorAll('button, [role="button"]')) {
      if (btn.hasAttribute('data-agy-supplier-composer-stop') || btn.hasAttribute('data-agy-supplier-send')) continue
      if (!isButtonVisible(btn) && !btn.hasAttribute('data-agy-supplier-hidden-anchor')) continue
      const label = `${btn.getAttribute('aria-label') || ''} ${btn.getAttribute('data-agy-original-aria-label') || ''} ${btn.title || ''} ${btn.getAttribute('data-testid') || ''}`
      if (/send|submit|发送|傳送|gửi|送信|전송/i.test(label) && !/record|voice|attach|upload|stop|cancel|停止|取消/i.test(label)) {
        return btn
      }
    }
    return null
  }

  function hasComposerInput(composer) {
    const ed = findEditor(composer)
    if (readEditorText(ed).trim()) return true
    try { if ((nativeInputBox(composer)?.getMediaAttachments?.()?.length || 0) > 0) return true } catch {}
    return Boolean(composer?.querySelector?.('img:not([data-agy-ext-root] img)'))
  }

  function clearHiddenAnchors(composer, keepSet = null) {
    if (!composer) return
    composer.querySelectorAll('[data-agy-supplier-hidden-anchor]').forEach(el => {
      if (!keepSet || !keepSet.has(el)) el.removeAttribute('data-agy-supplier-hidden-anchor')
    })
  }

  function isButtonVisible(btn) {
    if (!btn || btn.hidden) return false
    if (btn.style?.display === 'none' || btn.style?.visibility === 'hidden' || btn.style?.opacity === '0' || btn.getAttribute?.('aria-hidden') === 'true') return false
    const style = typeof getComputedStyle === 'function' ? getComputedStyle(btn) : null
    if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) return false
    if (typeof btn.getBoundingClientRect === 'function') {
      const rect = btn.getBoundingClientRect()
      if (rect && (rect.width === 0 || rect.height === 0)) return false
    }
    return true
  }

  function isReplaceableRightSlotButton(btn) {
    if (!btn) return false
    const testId = btn.getAttribute('data-testid') || ''
    const label = `${btn.getAttribute('aria-label') || ''} ${btn.getAttribute('data-agy-original-aria-label') || ''} ${btn.title || ''} ${testId}`
    if (/send|submit|发送|傳送|gửi|送信|전송/i.test(label) && !/attach|upload|stop|cancel|停止|取消/i.test(label)) return true
    if (/live|voice|talk|audio|dictat|speech|mic|语音|实时|说话|通话|录音|麦克风/i.test(label)) return true
    if (typeof btn.getBoundingClientRect === 'function') {
      const r = btn.getBoundingClientRect()
      if (r && r.width > 0 && r.height > 0) return r.width <= 48 && r.height <= 48
    }
    const text = (btn.textContent || '').replace(/\s+/g, '').trim()
    return (!text && Boolean(btn.querySelector?.('svg'))) || text.length <= 2
  }

  function sameSlotSiblingButtons(anchor, allButtons) {
    if (!anchor) return [anchor].filter(Boolean)
    const out = [anchor]
    const aRect = typeof anchor.getBoundingClientRect === 'function' ? anchor.getBoundingClientRect() : null
    for (const btn of allButtons) {
      if (btn === anchor) continue
      if (btn.parentElement === anchor.parentElement && aRect && typeof btn.getBoundingClientRect === 'function') {
        const r = btn.getBoundingClientRect()
        if (r && r.width > 0 && r.height > 0 && Math.abs(r.left - aRect.left) <= 12 && Math.abs(r.right - aRect.right) <= 12) {
          out.push(btn)
        }
      }
    }
    return out
  }

  function findComposerActionAnchor(composer) {
    if (!composer) return { anchor: null, hideAnchor: false, hideTargets: [], container: null, size: 0 }
    const trigger = composer.querySelector('[data-testid="model-selector-trigger"]')
    const editor = findEditor(composer)
    const rawNativeBtns = [...composer.querySelectorAll('button, [role="button"]')].filter(btn => {
      if (btn.hasAttribute('data-agy-supplier-composer-stop') || btn.hasAttribute('data-agy-supplier-send')) return false
      if (btn.closest?.('[data-agy-ext-root], [data-agy-supplier-menu]')) return false
      if (editor?.contains?.(btn)) return false
      if (trigger && (btn === trigger || trigger.contains?.(btn) || btn.contains?.(trigger))) return false
      return true
    })

    const sendBtn = findSendButton(composer)
    if (sendBtn) {
      let size = 0
      if (!sendBtn.hasAttribute('data-agy-supplier-hidden-anchor') && typeof sendBtn.getBoundingClientRect === 'function') {
        const r = sendBtn.getBoundingClientRect()
        if (r && r.width >= 24 && r.width <= 40) size = Math.round(r.width)
      }
      const hideTargets = sameSlotSiblingButtons(sendBtn, rawNativeBtns.filter(b => isButtonVisible(b)))
      return { anchor: sendBtn, hideAnchor: true, hideTargets, container: sendBtn.parentElement, size }
    }

    const prevAnchors = [...composer.querySelectorAll('[data-agy-supplier-hidden-anchor="true"]')]
      .filter(el => el.parentElement && composer.contains(el))
    if (prevAnchors.length) {
      return { anchor: prevAnchors[0], hideAnchor: true, hideTargets: prevAnchors, container: prevAnchors[0].parentElement, size: 0 }
    }

    const allBtns = rawNativeBtns.filter(btn => isButtonVisible(btn))
    if (!allBtns.length) return { anchor: null, hideAnchor: false, hideTargets: [], container: null, size: 0 }

    const trigRect = typeof trigger?.getBoundingClientRect === 'function' ? trigger.getBoundingClientRect() : null
    const hasTrigLayout = Boolean(trigRect && trigRect.width > 0 && trigRect.height > 0)

    let candidates = allBtns
    if (trigger) {
      const afterTrigger = allBtns.filter(btn => {
        if (hasTrigLayout && typeof btn.getBoundingClientRect === 'function') {
          const r = btn.getBoundingClientRect()
          if (r && r.width > 0 && r.height > 0) {
            const sameRow = Math.abs((r.top + r.height / 2) - (trigRect.top + trigRect.height / 2)) < 48
            return sameRow && r.left >= trigRect.right - 4
          }
        }
        if (typeof trigger.compareDocumentPosition === 'function') {
          return Boolean(trigger.compareDocumentPosition(btn) & 4)
        }
        return true
      })
      if (afterTrigger.length) candidates = afterTrigger
    }

    let rightmost = candidates[candidates.length - 1]
    let bestRight = -Infinity
    let bestSize = 0
    for (const btn of candidates) {
      if (typeof btn.getBoundingClientRect === 'function') {
        const r = btn.getBoundingClientRect()
        if (r && r.width > 0 && r.height > 0 && r.right >= bestRight) {
          bestRight = r.right
          rightmost = btn
          bestSize = (r.width >= 24 && r.width <= 40) ? Math.round(r.width) : 0
        }
      }
    }

    const hideAnchor = isReplaceableRightSlotButton(rightmost)
    const hideTargets = hideAnchor ? sameSlotSiblingButtons(rightmost, allBtns) : []
    return { anchor: rightmost, hideAnchor, hideTargets, container: rightmost.parentElement, size: bestSize }
  }

  function mountComposerAction(composer, btn, slot) {
    const { anchor, hideAnchor, hideTargets, container, size } = slot || {}
    const targets = Array.isArray(hideTargets) ? hideTargets.filter(Boolean) : (hideAnchor && anchor ? [anchor] : [])
    const keepSet = new Set(targets)
    clearHiddenAnchors(composer, keepSet)
    if (size >= 24 && size <= 40) {
      btn.style.width = `${size}px`
      btn.style.height = `${size}px`
    }
    for (const target of targets) target.setAttribute('data-agy-supplier-hidden-anchor', 'true')
    if (anchor?.parentElement) {
      btn.removeAttribute('data-agy-supplier-floating')
      composer.removeAttribute('data-agy-supplier-has-floating')
      if (btn.parentElement !== anchor.parentElement || btn.previousSibling !== anchor) {
        anchor.parentElement.insertBefore(btn, anchor.nextSibling || null)
      }
    } else if (container && container !== composer) {
      btn.removeAttribute('data-agy-supplier-floating')
      composer.removeAttribute('data-agy-supplier-has-floating')
      if (btn.parentElement !== container) container.appendChild(btn)
    } else {
      btn.setAttribute('data-agy-supplier-floating', 'true')
      composer.setAttribute('data-agy-supplier-has-floating', 'true')
      if (btn.parentElement !== composer) composer.appendChild(btn)
    }

    if (typeof btn.getBoundingClientRect === 'function') {
      const br = btn.getBoundingClientRect()
      if (br && br.width > 0 && br.height > 0) {
        const trigger = composer.querySelector('[data-testid="model-selector-trigger"]')
        for (const other of composer.querySelectorAll('button, [role="button"]')) {
          if (other === btn || other.hasAttribute('data-agy-supplier-hidden-anchor')) continue
          if (other.closest?.('[data-agy-ext-root], [data-agy-supplier-menu]')) continue
          if (trigger && (other === trigger || trigger.contains?.(other) || other.contains?.(trigger))) continue
          if (typeof other.getBoundingClientRect !== 'function') continue
          const r = other.getBoundingClientRect()
          if (!r || r.width <= 0 || r.height <= 0) continue
          const ox = Math.min(br.right, r.right) - Math.max(br.left, r.left)
          const oy = Math.min(br.bottom, r.bottom) - Math.max(br.top, r.top)
          if (ox > 4 && oy > 4) other.setAttribute('data-agy-supplier-hidden-anchor', 'true')
        }
      }
    }
  }

  function syncComposerGenerating() {
    const activeId = activePendingForConversation()
    const composers = [...document.querySelectorAll('[data-testid="agent-input-box"], .surface-composer-card')]
      .filter((el, idx, arr) => !arr.some((other, j) => j !== idx && other.contains?.(el)))
    const primary = findComposer()
    for (const composer of composers) {
      const existingStop = composer.querySelector('[data-agy-supplier-composer-stop]')
      const existingSend = composer.querySelector('[data-agy-supplier-send]')
      const isPrimary = !primary || composer === primary
      if (activeId && isPrimary) {
        composer.removeAttribute('data-agy-supplier-override-send')
        existingSend?.remove()
        composer.setAttribute('data-agy-supplier-generating', 'true')
        let stopBtn = existingStop
        if (!stopBtn) {
          stopBtn = document.createElement('button')
          stopBtn.type = 'button'
          stopBtn.className = 'agy-supplier-composer-stop'
          stopBtn.setAttribute('data-agy-ext-root', 'true')
          stopBtn.setAttribute('translate', 'no')
          stopBtn.setAttribute('aria-label', t("停止"))
          stopBtn.setAttribute('title', t("停止生成 (Esc)"))
          const sq = document.createElement('span')
          sq.setAttribute('aria-hidden', 'true')
          stopBtn.appendChild(sq)
        }
        stopBtn.setAttribute('data-agy-supplier-composer-stop', activeId)
        mountComposerAction(composer, stopBtn, findComposerActionAnchor(composer))
        continue
      }
      composer.removeAttribute('data-agy-supplier-generating')
      existingStop?.remove()
      const nativeSend = findSendButton(composer)
      const nativeDisabled = Boolean(nativeSend && (nativeSend.disabled || nativeSend.getAttribute('aria-disabled') === 'true'))
      if (state.selected && isPrimary && nativeDisabled && hasComposerInput(composer)) {
        composer.setAttribute('data-agy-supplier-override-send', 'true')
        let supSend = existingSend
        if (!supSend) {
          supSend = document.createElement('button')
          supSend.type = 'button'
          supSend.className = 'agy-supplier-composer-send'
          supSend.setAttribute('data-agy-supplier-send', 'true')
          supSend.setAttribute('data-agy-ext-root', 'true')
          supSend.setAttribute('translate', 'no')
          supSend.setAttribute('aria-label', t("发送消息"))
          supSend.setAttribute('title', t("发送给外接模型 (Enter)"))
          const arrow = document.createElement('span')
          arrow.setAttribute('aria-hidden', 'true')
          arrow.textContent = '→'
          supSend.appendChild(arrow)
        }
        mountComposerAction(composer, supSend, { anchor: nativeSend, hideAnchor: true, container: nativeSend?.parentElement, size: 0 })
      } else {
        composer.removeAttribute('data-agy-supplier-override-send')
        composer.removeAttribute('data-agy-supplier-has-floating')
        clearHiddenAnchors(composer)
        existingSend?.remove()
      }
    }
  }

  function stopRequest(id, buttonEl = null) {
    if (!id) return
    const convId = state.requestConversations.get(id) || conversationId()
    if (buttonEl) {
      buttonEl.disabled = true
      if (buttonEl.hasAttribute('data-agy-supplier-stop')) buttonEl.textContent = t("正在停止…")
    }
    const turnStop = document.querySelector(`[data-agy-supplier-stop="${safeEscape(id)}"]`)
    if (turnStop) {
      turnStop.disabled = true
      turnStop.textContent = t("正在停止…")
    }
    const compStop = document.querySelector(`[data-agy-supplier-composer-stop="${safeEscape(id)}"]`)
    if (compStop) compStop.disabled = true
    try { globalThis.__agySupplierBridge?.(JSON.stringify({ type: 'abort', requestId: id })) } catch {}
    if (!state.stopTimers.has(id)) {
      const timer = setTimeout(() => {
        state.stopTimers.delete(id)
        if (state.pending.has(id)) hostApi.stopped(id, convId)
      }, 2500)
      timer.unref?.()
      state.stopTimers.set(id, timer)
    }
  }

  function syncConversationChange() {
    if (state.creating) return false
    const current = conversationId()
    if (current === state.lastConversationId) return false
    state.lastConversationId = current
    state.pendingReasoning = null
    clearLandingStatus()
    state.selected = loadSelection(current)
    state.reasoning = loadReasoning(state.selected?.ref)
    reconcileStalePending(current)
    requestHistoryFromSidecar(current)
    void inheritForEmptyConversation()
    syncWorkspaceToSidecar()
    applyTrigger()
    refreshMenu(true)
    syncNativeModelMarks()
    syncTurns()
    syncComposerGenerating()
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
    const wasNearBottom = isNearBottom()
    const domNativeTurns = [...thread.children].filter(
      el => !el.hasAttribute('data-agy-supplier-turn') && Boolean(el.querySelector?.('[data-testid="user-input-step"]')),
    )
    const cachedFlags = state.nativeCountCache.get(current)
    const sliceFlags = collectNativeDialog().map(m => m.role === 'user')
    if (domNativeTurns.length > 0 && (!cachedFlags || state.lastDomNativeCount.get(current) !== domNativeTurns.length)) {
      state.lastDomNativeCount.set(current, domNativeTurns.length)
      refreshNativeTurnCount(current)
    }
    const flags = (Array.isArray(cachedFlags) && cachedFlags.length >= sliceFlags.length) ? cachedFlags : sliceFlags
    const totalUserTurns = Math.max(flags.filter(Boolean).length, domNativeTurns.length)
    const offset = Math.max(0, totalUserTurns - domNativeTurns.length)

    const anchorFor = turn => {
      if (typeof turn.nativeCountAtSend !== 'number' || !domNativeTurns.length) return null
      const userIdx = flags.length
        ? flags.slice(0, Math.max(0, turn.nativeCountAtSend)).filter(Boolean).length
        : turn.nativeCountAtSend
      const domIdx = userIdx - offset
      if (domIdx <= 0) return domNativeTurns[0]
      if (domIdx < domNativeTurns.length) return domNativeTurns[domIdx]
      return null
    }

    const groups = new Map()
    for (const stored of history) {
      const liveEntry = state.liveTurns.get(stored.id)
      const turn = liveEntry && liveEntry.convId === current ? liveEntry.turn : stored
      const beforeNode = anchorFor(turn)
      if (!groups.has(beforeNode)) groups.set(beforeNode, [])
      groups.get(beforeNode).push(turn)
    }

    let changed = false
    for (const [beforeNode, turnsInGroup] of groups.entries()) {
      let expectedNext = beforeNode
      for (let i = turnsInGroup.length - 1; i >= 0; i--) {
        const turn = turnsInGroup[i]
        let node = document.querySelector(`[data-agy-supplier-turn="${safeEscape(turn.id)}"][data-agy-supplier-conversation="${safeEscape(current)}"]`)
        if (!node) {
          node = renderTurn(turn, { convId: current })
        }
        const siblings = thread.children
        const curIdx = Array.prototype.indexOf.call(siblings, node)
        const expIdx = expectedNext ? Array.prototype.indexOf.call(siblings, expectedNext) : siblings.length
        const inRightPlace = node.parentElement === thread && curIdx !== -1 && expIdx !== -1 && curIdx + 1 === expIdx
        if (!inRightPlace) {
          thread.insertBefore(node, expectedNext || null)
          changed = true
        }
        expectedNext = node
      }
    }
    if (changed && wasNearBottom) scrollConversationToBottom()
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
      if (String(editor?.tagName || '').toUpperCase() === 'TEXTAREA') {
        editor.value = ''
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }))
        return
      }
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

  function formatTurnToolsSummary(tools) {
    if (!Array.isArray(tools) || !tools.length) return ''
    const MAX_ITEMS = 30
    const omitted = Math.max(0, tools.length - MAX_ITEMS)
    const slice = omitted ? tools.slice(-MAX_ITEMS) : tools
    const lines = slice.map(item => {
      const args = item?.args && typeof item.args === 'object' ? item.args : {}
      const hint = args.path || args.command || args.query || args.url || args.pattern || ''
      const shortHint = hint ? `(${String(hint).slice(0, 80)})` : ''
      const status = item?.status ? ` [${item.status}]` : ''
      const summary = item?.summary ? ` -> ${String(item.summary).slice(0, 80)}` : ''
      return `- ${item?.name || 'tool'}${shortHint}${status}${summary}`
    })
    const header = omitted
      ? `[已执行工具步骤 (共 ${tools.length} 步，省略前 ${omitted} 步)]`
      : `[已执行工具步骤 (${tools.length} 步)]`
    return `${header}\n${lines.join('\n')}`
  }

  function buildTurnAssistantContext(turn) {
    const parts = []
    const toolText = formatTurnToolsSummary(turn?.tools)
    if (toolText) parts.push(toolText)
    const ans = String(turn?.answer || '').trim()
    if (ans) parts.push(ans)
    if (turn?.error) parts.push(`[本轮中断原因: ${turn.error}]`)
    else if (turn?.stopped && !ans) parts.push('[本轮已暂停]')
    return parts.join('\n\n').trim()
  }

  async function collectContext(prompt) {
    const native = await nativeDialogMessages()
    const validTurns = readHistory()
      .filter(t => !t.pending && String(t.prompt || '').trim() && (
        Boolean(String(t.answer || '').trim())
        || (Array.isArray(t.tools) && t.tools.length > 0)
        || Boolean(t.error)
      ))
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
          const assistantContent = buildTurnAssistantContext(t)
          if (!assistantContent) continue
          interleaved.push({ role: 'user', content: t.prompt })
          interleaved.push({ role: 'assistant', content: assistantContent })
        }
      }
      if (i < native.length) interleaved.push(native[i])
    }
    for (const t of tailTurns) {
      const assistantContent = buildTurnAssistantContext(t)
      if (!assistantContent) continue
      interleaved.push({ role: 'user', content: t.prompt })
      interleaved.push({ role: 'assistant', content: assistantContent })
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
      try { globalThis.__agySupplierBridge?.(JSON.stringify({ type: 'abort', requestId })) } catch {}
      hostApi.error(requestId, "供应商响应长时间无活动，已自动中止", convId)
    }, 300_000)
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

  const SUPPORTED_IMG_MIME_RE = /^image\/(?:png|jpeg|jpg|webp|gif)$/i
  const IMAGE_FILE_EXT_RE = /\.(?:png|jpe?g|webp|gif)(?:[?#].*)?$/i
  const MAX_READ_BLOB_BYTES = 20 * 1024 * 1024
  const MAX_DATA_URL_CHARS = 5_500_000

  function normalizeImageMime(mime) {
    const low = String(mime || '').trim().toLowerCase().split(';')[0]
    if (low === 'image/jpg') return 'image/jpeg'
    return SUPPORTED_IMG_MIME_RE.test(low) ? low : ''
  }

  function detectImageMimeFromBytes(bytes, fallbackMime = '') {
    if (bytes && bytes.length >= 12) {
      if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
      if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
      if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif'
      if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
    }
    return normalizeImageMime(fallbackMime)
  }

  function bytesToBase64(input) {
    if (!input) return ''
    let bytes = null
    if (input instanceof Uint8Array) bytes = input
    else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input)
    else if (ArrayBuffer.isView(input)) bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    else if (Array.isArray(input) && input.length && typeof input[0] === 'number') bytes = Uint8Array.from(input)
    if (!bytes || !bytes.length) return ''
    if (typeof btoa === 'function') {
      const CHUNK = 0x8000
      let bin = ''
      for (let i = 0; i < bytes.length; i += CHUNK) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK))
      }
      return btoa(bin)
    }
    if (typeof Buffer === 'function') return Buffer.from(bytes).toString('base64')
    const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    let out = ''
    for (let i = 0; i < bytes.length; i += 3) {
      const a = bytes[i]
      const b = i + 1 < bytes.length ? bytes[i + 1] : 0
      const c = i + 2 < bytes.length ? bytes[i + 2] : 0
      const n = (a << 16) | (b << 8) | c
      out += alpha[(n >> 18) & 63] + alpha[(n >> 12) & 63]
        + (i + 1 < bytes.length ? alpha[(n >> 6) & 63] : '=')
        + (i + 2 < bytes.length ? alpha[n & 63] : '=')
    }
    return out
  }

  async function compressImageDataUrl(dataUrl) {
    if (!dataUrl || dataUrl.length <= MAX_DATA_URL_CHARS) return dataUrl
    if (typeof Image !== 'function' || typeof document?.createElement !== 'function') return ''
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image()
        el.onload = () => resolve(el)
        el.onerror = () => reject(new Error('load failed'))
        el.src = dataUrl
      })
      const w0 = img.naturalWidth || img.width || 0
      const h0 = img.naturalHeight || img.height || 0
      if (!w0 || !h0) return ''
      for (const [maxEdge, quality] of [[2048, 0.85], [1600, 0.78], [1280, 0.72]]) {
        const scale = Math.min(1, maxEdge / Math.max(w0, h0))
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(w0 * scale))
        canvas.height = Math.max(1, Math.round(h0 * scale))
        const ctx = canvas.getContext?.('2d')
        if (!ctx) return ''
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
        const out = canvas.toDataURL('image/jpeg', quality)
        if (out && out.length <= MAX_DATA_URL_CHARS) return out
      }
    } catch {}
    return ''
  }

  async function normalizeOrCompressDataUrl(raw) {
    const s = String(raw || '').trim().replace(/^data:image\/jpg;base64,/i, 'data:image/jpeg;base64,')
    if (!/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(s)) return ''
    if (s.length <= MAX_DATA_URL_CHARS) return s
    return compressImageDataUrl(s)
  }

  async function blobToDataUrl(blob) {
    if (!blob || blob.size <= 0 || blob.size > MAX_READ_BLOB_BYTES) return ''
    let raw = ''
    if (typeof FileReader === 'function') {
      raw = await new Promise(resolve => {
        const reader = new FileReader()
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
        reader.onerror = () => resolve('')
        reader.readAsDataURL(blob)
      })
    } else if (typeof blob.arrayBuffer === 'function') {
      const bytes = new Uint8Array(await blob.arrayBuffer())
      const mime = detectImageMimeFromBytes(bytes, blob.type || '')
      const b64 = mime ? bytesToBase64(bytes) : ''
      if (mime && b64) raw = `data:${mime};base64,${b64}`
    }
    if (!raw) return ''
    if (/^data:image\/bmp;base64,/i.test(raw)) return compressImageDataUrl(raw)
    if (!/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,/i.test(raw)) return ''
    return normalizeOrCompressDataUrl(raw)
  }

  async function blobUrlToDataUrl(url) {
    if (typeof fetch !== 'function') return ''
    try {
      const res = await fetch(url)
      if (!res.ok) return ''
      const blob = await res.blob()
      return await blobToDataUrl(blob)
    } catch { return '' }
  }

  async function imgElementToDataUrl(img) {
    if (!img) return ''
    const src = String(img.getAttribute?.('src') || img.src || '').trim()
    if (!src) return ''
    if (/^data:image\//i.test(src)) return normalizeOrCompressDataUrl(src)
    if (/^(?:blob:|https?:|plugin:|agy-)/i.test(src)) {
      const fetched = await blobUrlToDataUrl(src)
      if (fetched) return fetched
    }
    try {
      const w = img.naturalWidth || img.width || 0
      const h = img.naturalHeight || img.height || 0
      if (img.complete && w >= 24 && h >= 24 && typeof document?.createElement === 'function') {
        const canvas = document.createElement('canvas')
        const scale = Math.min(1, 2048 / Math.max(w, h))
        canvas.width = Math.max(1, Math.round(w * scale))
        canvas.height = Math.max(1, Math.round(h * scale))
        const ctx = canvas.getContext?.('2d')
        if (ctx) {
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
          const png = canvas.toDataURL('image/png')
          const out = await normalizeOrCompressDataUrl(png)
          if (out) return out
        }
      }
    } catch {}
    return ''
  }

  function nativeInputBox(composer) {
    const fromFiber = fiberValue(composer || findComposer(), v => v?.inputBoxRef?.current)?.inputBoxRef?.current
    if (fromFiber) return fromFiber
    try { return globalThis.__agyNativeAdapter?.findComposer?.(composer)?.box || null } catch { return null }
  }

  function clearComposerAttachments(composer) {
    try {
      const box = nativeInputBox(composer)
      if (typeof box?.setMediaAttachments === 'function') box.setMediaAttachments([])
    } catch {}
  }

  async function extractSingleMediaAttachment(item) {
    if (!item || typeof item !== 'object') return { dataUrl: '', fileUri: '' }
    const mimeHint = String(item.mimeType || item.mime || item.type || item.inlineData?.mimeType || item.file?.type || '').toLowerCase()
    const pushBytes = async (rawVal, hint) => {
      if (!rawVal) return ''
      if (typeof rawVal === 'string') {
        const clean = rawVal.trim()
        if (/^data:image\//i.test(clean)) return normalizeOrCompressDataUrl(clean)
        const m = normalizeImageMime(hint)
        if (m && clean.length >= 4 && !/[^A-Za-z0-9+/=\s]/.test(clean)) {
          return normalizeOrCompressDataUrl(`data:${m};base64,${clean.replace(/\s+/g, '')}`)
        }
        return ''
      }
      const bytes = rawVal instanceof Uint8Array
        ? rawVal
        : (rawVal instanceof ArrayBuffer ? new Uint8Array(rawVal) : (ArrayBuffer.isView(rawVal) ? new Uint8Array(rawVal.buffer, rawVal.byteOffset, rawVal.byteLength) : null))
      if (!bytes || !bytes.length || bytes.length > MAX_READ_BLOB_BYTES) return ''
      const mime = detectImageMimeFromBytes(bytes, hint)
      if (!mime) return ''
      const b64 = bytesToBase64(bytes)
      return b64 ? normalizeOrCompressDataUrl(`data:${mime};base64,${b64}`) : ''
    }

    // 1. Antigravity protobuf oneof: item.payload = { case: 'inlineData', value: Uint8Array | string }
    if (item.payload?.case === 'inlineData' && item.payload?.value) {
      const out = await pushBytes(item.payload.value, mimeHint)
      if (out) return { dataUrl: out, fileUri: '' }
    }
    // 2. Direct inlineData / base64 / bytes / data fields
    for (const candidate of [item.inlineData?.data, item.base64, item.bytes, item.data]) {
      if (!candidate) continue
      const out = await pushBytes(candidate, mimeHint)
      if (out) return { dataUrl: out, fileUri: '' }
    }
    // 3. File / Blob object
    for (const blobCand of [item.file, item.blob]) {
      if (blobCand && typeof blobCand === 'object' && typeof blobCand.size === 'number') {
        const out = await blobToDataUrl(blobCand)
        if (out) return { dataUrl: out, fileUri: '' }
      }
    }
    // 4. URL / URI fields (data:, blob:, http(s):, file://)
    for (const urlRaw of [item.dataUrl, item.url, item.previewUrl, item.src, item.uri, item.fileUri]) {
      const u = String(urlRaw || '').trim()
      if (!u) continue
      if (/^data:image\//i.test(u)) {
        const out = await normalizeOrCompressDataUrl(u)
        if (out) return { dataUrl: out, fileUri: '' }
      } else if (/^(?:blob:|https?:|plugin:|agy-)/i.test(u)) {
        const out = await blobUrlToDataUrl(u)
        if (out) return { dataUrl: out, fileUri: '' }
      } else if (/^file:\/\//i.test(u)) {
        const fetched = await blobUrlToDataUrl(u)
        if (fetched) return { dataUrl: fetched, fileUri: '' }
        if (IMAGE_FILE_EXT_RE.test(u) || normalizeImageMime(mimeHint)) {
          return { dataUrl: '', fileUri: u }
        }
      }
    }
    // 5. Thumbnail fallback (Uint8Array or data URL)
    if (item.thumbnail) {
      const out = await pushBytes(item.thumbnail, mimeHint || 'image/png')
      if (out) return { dataUrl: out, fileUri: '' }
    }
    return { dataUrl: '', fileUri: '' }
  }

  async function extractComposerAttachments(composer) {
    if (!composer) return { images: [], imageUris: [], hasUnsupported: false }
    const images = []
    const imageUris = []
    let hasUnsupported = false
    const totalCount = () => images.length + imageUris.length
    const pushImage = dataUrl => {
      if (!dataUrl || images.includes(dataUrl)) return
      if (totalCount() < MAX_ATTACH_IMAGES) images.push(dataUrl)
      else hasUnsupported = true
    }
    const pushUri = uri => {
      if (!uri || imageUris.includes(uri)) return
      if (totalCount() < MAX_ATTACH_IMAGES) imageUris.push(uri)
      else hasUnsupported = true
    }

    let nativeCount = 0
    try {
      const nativeMedia = nativeInputBox(composer)?.getMediaAttachments?.()
      if (Array.isArray(nativeMedia) && nativeMedia.length) {
        nativeCount = nativeMedia.length
        for (const item of nativeMedia) {
          const { dataUrl, fileUri } = await extractSingleMediaAttachment(item)
          if (dataUrl) pushImage(dataUrl)
          else if (fileUri) pushUri(fileUri)
          else hasUnsupported = true
        }
      }
    } catch {}

    // Fallback to DOM <img> thumbnails if nativeMedia was absent or yielded fewer images than expected
    if (nativeCount === 0 || totalCount() < nativeCount) {
      const imgNodes = [...composer.querySelectorAll('img')]
        .filter(img => !img.closest?.('[data-agy-ext-root], [data-agy-powertools-root]'))
      let domExtracted = 0
      for (const img of imgNodes) {
        const w = Number(img.width || 0)
        const h = Number(img.height || 0)
        if (w > 0 && w < 24 && h > 0 && h < 24) continue
        const src = String(img.getAttribute('src') || '').trim()
        if (!src) continue
        if (/^file:\/\//i.test(src) && IMAGE_FILE_EXT_RE.test(src)) {
          const fetched = await imgElementToDataUrl(img)
          if (fetched) { pushImage(fetched); domExtracted++ }
          else { pushUri(src); domExtracted++ }
          continue
        }
        const dataUrl = totalCount() < MAX_ATTACH_IMAGES ? await imgElementToDataUrl(img) : ''
        if (dataUrl) { pushImage(dataUrl); domExtracted++ }
        else if (nativeCount === 0) hasUnsupported = true
      }
      if (nativeCount > 0 && domExtracted > 0 && totalCount() >= nativeCount) {
        hasUnsupported = false
      }
    }
    if (nativeCount === 0) {
      const chipNodes = [...composer.querySelectorAll('[data-testid*="attachment"], [data-testid*="file-chip"]')]
        .filter(node => !node.closest?.('[data-agy-ext-root], [data-agy-powertools-root]'))
      for (const chip of chipNodes) {
        const insideImg = chip.querySelector?.('img')
        if (!insideImg) hasUnsupported = true
      }
    }
    return { images, imageUris, hasUnsupported }
  }

  async function dispatchPrompt(prompt, selected, reasoning, { clearFromComposer = false, composer: explicitComposer = null, images: presetImages = null } = {}) {
    const composer = explicitComposer || findComposer()
    const extracted = Array.isArray(presetImages)
      ? { images: presetImages, imageUris: [], hasUnsupported: false }
      : (clearFromComposer ? await extractComposerAttachments(composer) : { images: [], imageUris: [], hasUnsupported: false })
    const images = extracted.images
    const imageUris = extracted.imageUris || []
    const totalImages = images.length + imageUris.length
    if ((!prompt && !totalImages) || !selected) return
    if (state.creating) return
    if (state.pending.size >= 2) {
      showLandingStatus(t("已有多个进行中的外接请求，请等待完成或先停止其中一个。"), true, { timeoutMs: 4000 })
      return
    }

    const hasAttachment = extracted.hasUnsupported
    if (hasAttachment) {
      showLandingStatus(
        totalImages > 0
          ? t("注意：部分非图片或超大附件已跳过，已附带 {0} 张图片发送。", totalImages)
          : t("注意：供应商直连暂不支持转发图片或文件附件，仅发送文本内容。"),
        false,
        { timeoutMs: 4000 },
      )
    }

    const landing = !hasConversationView()
    if (landing && !canCreateConversation(composer)) {
      showLandingStatus(t("当前页无法自动新建会话，请先点左侧「新建会话」并进入聊天页后再发送。"), true)
      return
    }
    state.creating = true
    let targetConvId = conversationId()
    try {
      if (landing) {
        showLandingStatus(t("正在创建新的供应商会话…"), false, { timeoutMs: 0 })
        try {
          await createLandingConversation(prompt || t("[图片]"), selected.ref, composer)
          showLandingStatus(t("已进入新会话，正在请求供应商…"), false, { timeoutMs: 3000 })
        } catch (error) {
          showLandingStatus(t("创建会话失败：{0}", error?.message || error), true)
          return
        }
      }
      if (clearFromComposer) {
        const ed = findEditor(composer) || findEditor()
        if (ed) clearEditor(ed)
        if (totalImages) clearComposerAttachments(composer)
      }
      targetConvId = conversationId()
      if (landing) {
        const previous = readHistory('agySupplierHistory:/')
        if (previous.length) writeHistory(previous, historyKeyFor(targetConvId))
        try {
          localStorage.removeItem('agySupplierHistory:/')
          localStorage.removeItem('agySupplierSelection:/')
          localStorage.setItem(selectionKeyFor(targetConvId), selected.ref)
          localStorage.setItem(LAST_SELECTION_KEY, selected.ref)
        } catch {}
        state.lastConversationId = targetConvId
        state.selected = modelByRef(selected.ref) || selected
        state.reasoning = reasoning
        syncUiStateToSidecar({ conversationId: targetConvId, selectedRef: selected.ref, lastSelection: selected.ref })
        applyTrigger()
        refreshMenu(true)
      }
    } finally {
      state.creating = false
    }

    const nativeSnapshot = await nativeDialogMessages()
    const key = historyKeyFor(targetConvId)
    const history = readHistory(key)
    if (!landing && nativeSnapshot.length === 0 && history.length === 0 && !isLandingRoute(targetConvId)) {
      const title = String(prompt || '').replace(/\s+/g, ' ').trim().slice(0, 60)
      const svc = nativeService(composer)
      if (title && typeof svc?.updateConversationAnnotations === 'function') {
        try { void svc.updateConversationAnnotations([targetConvId], { title }, true) } catch {}
      }
    }
    const id = uid()
    const now = Date.now()
    const turn = {
      id,
      prompt,
      ...(images.length ? { images } : {}),
      ...(!images.length && imageUris.length ? { imageCount: imageUris.length } : {}),
      label: selected.label,
      ref: selected.ref,
      effort: reasoning,
      trace: '',
      answer: '',
      at: now,
      nativeCountAtSend: nativeSnapshot.length,
      pending: true,
    }
    history.push(turn)
    writeHistory(history, key)

    state.pending.add(id)
    state.requestConversations.set(id, targetConvId)
    state.liveTurns.set(id, { convId: targetConvId, turn: { ...turn }, startedAt: now, thinkStartAt: 0, lastWrite: now })
    touchWatchdog(id, targetConvId)
    renderTurn(turn, { live: true, convId: targetConvId })
    syncComposerGenerating()
    if (!landing && !hasAttachment) clearLandingStatus()

    if (!ensureBindings()) {
      state.pending.delete(id)
      state.requestConversations.delete(id)
      state.liveTurns.delete(id)
      clearRequestTimers(id)
      syncComposerGenerating()
      updateTurn(id, { pending: false, answer: '', error: '供应商标记桥未连接，请重启 Antigravity 让插件 sidecar 完成注入。' }, targetConvId)
      return
    }
    const contextMessages = await collectContext(prompt)
    if (totalImages && !prompt) {
      contextMessages.push({ role: 'user', content: '', ...(images.length ? { images } : {}) })
    } else if (images.length && contextMessages.length) {
      contextMessages[contextMessages.length - 1] = { ...contextMessages[contextMessages.length - 1], images }
    }
    const activeWorkspaceUri = resolveActiveWorkspaceUri(composer)
    const payload = {
      type: 'complete',
      requestId: id,
      conversationId: targetConvId,
      ref: selected.ref,
      reasoning,
      locale,
      ...(activeWorkspaceUri ? { cwd: activeWorkspaceUri } : {}),
      toolsMode: state.mixConfig?.chatToolsMode || 'web_readonly',
      messages: contextMessages,
      ...(images.length ? { images } : {}),
      ...(imageUris.length ? { imageUris } : {}),
      system: 'You are a helpful assistant answering inside the Antigravity chat box through a custom supplier model. Be concise, accurate, and format code in Markdown fenced blocks.',
    }
    try {
      globalThis.__agySupplierBridge(JSON.stringify(payload))
    } catch (error) {
      state.pending.delete(id)
      state.requestConversations.delete(id)
      state.liveTurns.delete(id)
      clearRequestTimers(id)
      syncComposerGenerating()
      updateTurn(id, { pending: false, error: `无法调用供应商桥：${error?.message || error}` }, targetConvId)
    }
  }

  async function submitCustom(composer = null) {
    const activeComposer = composer || findComposer()
    const editor = findEditor(activeComposer)
    const selected = state.selected
    if (!editor || !selected) return
    const prompt = readEditorText(editor).trim()
    const hasNativeMedia = (() => { try { return (nativeInputBox(activeComposer)?.getMediaAttachments?.()?.length || 0) > 0 } catch { return false } })()
    const hasImg = hasNativeMedia || Boolean(activeComposer?.querySelector?.('img:not([data-agy-ext-root] img)'))
    if (!prompt && !hasImg) return
    await dispatchPrompt(prompt, selected, state.reasoning, { clearFromComposer: true, composer: activeComposer })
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
    runtimeHash,
    setCatalog(catalog) {
      state.catalog = Array.isArray(catalog) ? catalog : []
      state.lastConversationId = conversationId()
      if (!state.selected) {
        state.selected = loadSelection()
        state.reasoning = loadReasoning(state.selected?.ref)
      } else {
        state.selected = modelByRef(state.selected.ref) || state.selected
        state.reasoning = normalizeEffortForModel(state.reasoning, state.selected)
      }
      reconcileStalePending(state.lastConversationId)
      requestHistoryFromSidecar(state.lastConversationId)
      refreshMenu(true)
      applyTrigger()
      syncTurns()
      return { ok: true, models: allModels().length }
    },
    hydrateUiState(uiState) {
      if (!uiState || typeof uiState !== 'object') return false
      state.uiState = {
        lastSelection: typeof uiState.lastSelection === 'string' ? uiState.lastSelection : '',
        selections: uiState.selections && typeof uiState.selections === 'object' ? uiState.selections : {},
        reasoning: uiState.reasoning && typeof uiState.reasoning === 'object' ? uiState.reasoning : {},
      }
      try {
        if (state.uiState.lastSelection && !localStorage.getItem(LAST_SELECTION_KEY)) {
          localStorage.setItem(LAST_SELECTION_KEY, state.uiState.lastSelection)
        }
        for (const [cid, ref] of Object.entries(state.uiState.selections)) {
          if (typeof ref === 'string' && localStorage.getItem(selectionKeyFor(cid)) === null) localStorage.setItem(selectionKeyFor(cid), ref)
        }
        for (const [ref, eff] of Object.entries(state.uiState.reasoning)) {
          if (eff && !localStorage.getItem(reasoningKey(ref))) localStorage.setItem(reasoningKey(ref), eff)
        }
      } catch {}
      if (!state.selected) {
        state.selected = loadSelection()
        state.reasoning = loadReasoning(state.selected?.ref)
        applyTrigger()
        refreshMenu(true)
      }
      requestHistoryFromSidecar(conversationId())
      void inheritForEmptyConversation()
      return true
    },
    hydrateHistory(convId, diskTurns, selectedRef = '') {
      const targetConvId = String(convId || '').trim()
      if (!targetConvId) return false
      state.hydratedConvs.add(targetConvId)
      const key = historyKeyFor(targetConvId)
      const localTurns = readHistory(key)
      const byId = new Map()
      for (const dt of (Array.isArray(diskTurns) ? diskTurns : [])) {
        if (dt && typeof dt === 'object' && dt.id) byId.set(dt.id, { ...dt })
      }
      for (const lt of localTurns) {
        if (!lt || typeof lt !== 'object' || !lt.id) continue
        const prev = byId.get(lt.id)
        if (!prev || lt.pending || (!prev.answer && lt.answer) || String(lt.answer || '').length >= String(prev.answer || '').length) {
          byId.set(lt.id, lt)
        }
      }
      const merged = [...byId.values()].sort((a, b) => Number(a.at || 0) - Number(b.at || 0))
      for (const turn of merged) {
        if (turn.pending && !state.pending.has(turn.id)) {
          turn.pending = false
          if (!turn.error && !turn.stopped) turn.error = "连接已中断或页面已刷新，请求未完成"
        }
      }
      if (merged.length) {
        state.emptyHistories.delete(targetConvId)
        writeHistory(merged, key, { syncDisk: false })
      } else if (Array.isArray(diskTurns)) {
        state.emptyHistories.add(targetConvId)
      }
      if (selectedRef) {
        try {
          if (localStorage.getItem(selectionKeyFor(targetConvId)) === null) localStorage.setItem(selectionKeyFor(targetConvId), selectedRef)
        } catch {}
      }
      if (targetConvId === conversationId()) {
        void inheritForEmptyConversation()
        if (!state.selected && selectedRef) {
          state.selected = loadSelection(targetConvId)
          state.reasoning = loadReasoning(state.selected?.ref)
        }
        applyTrigger()
        refreshMenu(true)
        syncTurns()
        syncComposerGenerating()
      }
      return true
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
      if (live.thinkStartAt && !live.turn.thinkMs) {
        live.turn.thinkMs = Math.max(1, Date.now() - live.thinkStartAt)
      }
      live.turn.answer = `${live.turn.answer || ''}${text || ''}`
      touchWatchdog(requestId, targetConvId)
      if (Date.now() - live.lastWrite >= 400) flushLiveTurn(requestId)
      if (targetConvId === conversationId()) {
        const body = document.querySelector(`[data-agy-supplier-turn="${safeEscape(requestId)}"] .agy-supplier-body`)
        if (body) {
          const shouldScroll = isNearBottom()
          body.removeAttribute('data-pending-status')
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
      if (!state.pending.has(requestId) && !state.liveTurns.has(requestId)) return false
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      let live = state.liveTurns.get(requestId)
      if (!live) {
        const stored = readHistory(historyKeyFor(targetConvId)).find(t => t.id === requestId)
        if (!stored) return false
        live = { convId: targetConvId, turn: { ...stored }, lastWrite: 0 }
        state.liveTurns.set(requestId, live)
      }
      if (!live.thinkStartAt) live.thinkStartAt = Date.now()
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
            details = buildThinkingDetails(requestId, live.turn.trace, 0)
            assistant?.insertBefore(details, body)
          } else {
            details.querySelector('.agy-supplier-thinking-label').textContent = t("思考过程 · {0} 字", live.turn.trace.length)
            const mdEl = details.querySelector('.trace-md')
            if (mdEl) mdEl.innerHTML = renderMarkdown(live.turn.trace)
            else {
              const traceEl = details.querySelector('.trace')
              if (traceEl) traceEl.textContent = live.turn.trace
            }
          }
          if (body && !live.turn.answer) {
            body.setAttribute('data-pending-status', 'true')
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
      if (!state.pending.has(requestId) && !state.liveTurns.has(requestId)) return false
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
      if (idx >= 0) {
        const prev = list[idx]
        const mergedArgs = {
          ...(prev.args && typeof prev.args === 'object' ? prev.args : {}),
          ...(ev.args && typeof ev.args === 'object' ? ev.args : {}),
        }
        list[idx] = { ...prev, ...ev, args: mergedArgs }
      } else {
        list.push(ev)
      }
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
            txt.textContent = formatToolStepText(item)
            txt.title = `${item.name}${item.summary ? ` → ${item.summary}` : ''}`
            row.append(dot, txt)
            return row
          }))
          if (body && !live.turn.answer) {
            body.setAttribute('data-pending-status', 'true')
            body.textContent = running ? t("正在执行 {0}…", running.name) : t("正在思考…")
            const caret = document.createElement('span')
            caret.className = 'agy-supplier-caret'
            body.appendChild(caret)
          }
          if (shouldScroll) scrollConversationToBottom()
        }
      }
      return true
    },
    heartbeat(requestId, convId, statusText = '') {
      if (!state.pending.has(requestId)) return false
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      touchWatchdog(requestId, targetConvId)
      if (statusText && targetConvId === conversationId()) {
        const live = state.liveTurns.get(requestId)
        if (live && !live.turn.answer) {
          const body = document.querySelector(`[data-agy-supplier-turn="${safeEscape(requestId)}"] .agy-supplier-body`)
          if (body) {
            body.textContent = diagnostic(statusText)
            const caret = document.createElement('span')
            caret.className = 'agy-supplier-caret'
            body.appendChild(caret)
          }
        }
      }
      return true
    },
    complete(requestId, text, convId, trace, meta = null) {
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      const live = state.liveTurns.get(requestId)
      if (!state.pending.has(requestId) && !live) return false
      state.pending.delete(requestId)
      state.requestConversations.delete(requestId)
      clearRequestTimers(requestId)
      const now = Date.now()
      const storedAt = live?.startedAt || live?.turn?.at || readHistory(historyKeyFor(targetConvId)).find(t => t.id === requestId)?.at || now
      const patch = { answer: text || '', pending: false, error: null, stopped: false, durationMs: Math.max(0, now - storedAt) }
      if (Array.isArray(live?.turn?.tools)) patch.tools = finalizePendingTools(live.turn.tools, 'ok')
      if (meta && typeof meta.label === 'string' && meta.label.trim()) patch.label = meta.label.trim()
      if (trace) patch.trace = trace
      else if (live?.turn?.trace) patch.trace = live.turn.trace
      if (live?.turn?.thinkMs) patch.thinkMs = live.turn.thinkMs
      else if (live?.thinkStartAt) patch.thinkMs = Math.max(1, now - live.thinkStartAt)
      updateTurn(requestId, patch, targetConvId)
      state.liveTurns.delete(requestId)
      syncComposerGenerating()
      return true
    },
    stopped(requestId, convId) {
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      const live = state.liveTurns.get(requestId)
      if (!state.pending.has(requestId) && !live) return false
      state.pending.delete(requestId)
      state.requestConversations.delete(requestId)
      clearRequestTimers(requestId)
      const now = Date.now()
      const storedAt = live?.startedAt || live?.turn?.at || readHistory(historyKeyFor(targetConvId)).find(t => t.id === requestId)?.at || now
      const patch = { pending: false, error: null, stopped: true, durationMs: Math.max(0, now - storedAt) }
      if (Array.isArray(live?.turn?.tools)) patch.tools = finalizePendingTools(live.turn.tools, 'error')
      if (live?.turn?.answer) patch.answer = live.turn.answer
      if (live?.turn?.trace) patch.trace = live.turn.trace
      if (live?.turn?.thinkMs) patch.thinkMs = live.turn.thinkMs
      else if (live?.thinkStartAt) patch.thinkMs = Math.max(1, now - live.thinkStartAt)
      updateTurn(requestId, patch, targetConvId)
      state.liveTurns.delete(requestId)
      syncComposerGenerating()
      return true
    },
    error(requestId, message, convId) {
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      const live = state.liveTurns.get(requestId)
      if (!state.pending.has(requestId) && !live) return false
      state.pending.delete(requestId)
      state.requestConversations.delete(requestId)
      clearRequestTimers(requestId)
      const now = Date.now()
      const storedAt = live?.startedAt || live?.turn?.at || readHistory(historyKeyFor(targetConvId)).find(t => t.id === requestId)?.at || now
      const patch = { pending: false, error: String(message || "供应商调用失败"), stopped: false, durationMs: Math.max(0, now - storedAt) }
      if (Array.isArray(live?.turn?.tools)) patch.tools = finalizePendingTools(live.turn.tools, 'error')
      if (live?.turn?.answer) patch.answer = live.turn.answer
      if (live?.turn?.trace) patch.trace = live.turn.trace
      if (live?.turn?.thinkMs) patch.thinkMs = live.turn.thinkMs
      updateTurn(requestId, patch, targetConvId)
      state.liveTurns.delete(requestId)
      syncComposerGenerating()
      return true
    },
    setMixConfig(cfg) {
      saveMixConfigLocal({
        ...(cfg || {}),
        hideUpgradeBanner: Boolean(cfg?.hideUpgradeBanner),
        orchestratorExecutor: typeof cfg?.orchestratorExecutor === 'string' ? cfg.orchestratorExecutor : '',
        orchestratorExecutorReasoning: typeof cfg?.orchestratorExecutorReasoning === 'string' ? cfg.orchestratorExecutorReasoning : '',
      })
      applyTrigger()
      refreshMenu(true)
      if (state.openSubmenu?.kind === 'executor') {
        renderSubmenuPortal(document.querySelector('[data-agy-supplier-exec-trigger]'))
      }
      return { ok: true, mixConfig: { ...state.mixConfig } }
    },
    notify(text, isError = false) {
      showLandingStatus(String(text || ''), Boolean(isError), { timeoutMs: 4000 })
      return true
    },
    state() {
      return { version: VERSION, conversationId: conversationId(), selected: state.selected, reasoning: state.reasoning, pendingReasoning: state.pendingReasoning, mixConfig: { ...state.mixConfig }, models: allModels().length, pending: [...state.pending], bridgeReady: state.bridgeReady, creating: state.creating }
    },
    ping() { ensureBindings(); return true },
    dispose() {
      clearInterval(state.timer)
      if (state.observerTimer) { clearTimeout(state.observerTimer); state.observerTimer = null }
      if (state.landingTimer) { clearTimeout(state.landingTimer); state.landingTimer = null }
      state.historyIdsCache.clear()
      state.nativeCountCache.clear()
      state.nativeCountInflight.clear()
      state.lastDomNativeCount.clear()
      for (const t of state.historySyncTimers.values()) clearTimeout(t)
      state.historySyncTimers.clear()
      for (const id of [...state.stopTimers.keys()]) clearRequestTimers(id)
      for (const observer of state.observers) observer.disconnect()
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('input', onInput, true)
      document.removeEventListener?.('mouseover', onMouseOver, true)
      window.removeEventListener?.('mouseup', onMouseUp, true)
      window.removeEventListener('click', onClick, true)
      window.removeEventListener?.('popstate', onPopState)
      closeSubmenuPortal()
      state.effortPopoverOpen = false
      renderEffortPortal(null)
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
      document.querySelectorAll('[data-agy-supplier-generating]').forEach(el => {
        el.removeAttribute('data-agy-supplier-generating')
      })
      document.querySelectorAll('[data-agy-supplier-override-send]').forEach(el => {
        el.removeAttribute('data-agy-supplier-override-send')
      })
      document.querySelectorAll('[data-agy-supplier-hidden-anchor]').forEach(el => {
        el.removeAttribute('data-agy-supplier-hidden-anchor')
      })
      document.querySelectorAll('[data-agy-supplier-has-floating]').forEach(el => {
        el.removeAttribute('data-agy-supplier-has-floating')
      })
      document.querySelectorAll('[data-agy-supplier-effort-host]').forEach(el => {
        el.removeAttribute('data-agy-supplier-effort-host')
      })
      document.documentElement?.removeAttribute?.('data-agy-hide-upgrade')
      document.querySelectorAll('[data-agy-supplier-menu],[data-agy-supplier-portal],[data-agy-supplier-effort-portal],[data-agy-supplier-trigger-effort],[data-agy-supplier-thread],[data-agy-supplier-turn],[data-agy-supplier-status],[data-agy-supplier-composer-stop],[data-agy-supplier-send],#agy-supplier-style').forEach(el => el.remove())
      delete globalThis.__agySupplier
      delete globalThis.__agySupplierHost
    },
  }

  function isNativeModelPanelSelection(target) {
    if (!target || target.closest?.('[data-agy-supplier-menu], [data-agy-supplier-portal], [data-agy-supplier-effort-portal], [data-agy-supplier-trigger-effort]')) return false
    if (target.closest?.('[data-testid="model-selector-view-usage"], [data-testid="model-selector-plan-footer"], [data-testid="model-quota-plan-footer"], [data-testid="model-quota-panel"]')) return false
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
    if (
      event.key === 'Escape'
      && (state.effortPopoverOpen || state.openSubmenu)
    ) {
      state.effortPopoverOpen = false
      renderEffortPortal(null)
      closeSubmenuPortal()
      refreshMenu(true)
      return
    }
    if (
      event.key === 'Escape'
      && !event.defaultPrevented
      && !event.isComposing
      && event.keyCode !== 229
      && !isOpenListbox()
      && !isInlineMessageEdit(event.target)
      && !document.querySelector('[data-testid="model-selector-panel"], [role="dialog"], [role="menu"], [aria-modal="true"]')
    ) {
      const tag = String(event.target?.tagName || '').toUpperCase()
      const inOtherInput = (tag === 'INPUT' || tag === 'TEXTAREA') && !findComposer(event.target)?.contains(event.target)
      const activeId = inOtherInput ? '' : activePendingForConversation()
      if (activeId) {
        event.preventDefault()
        event.stopImmediatePropagation()
        stopRequest(activeId)
        return
      }
    }
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.isComposing || event.keyCode === 229 || event.key === 'Process') return
    if (isOpenListbox() || isInlineMessageEdit(event.target)) return
    if (isSendWithModEnterEnabled() && !(event.ctrlKey || event.metaKey)) return
    const composer = findComposer(event.target)
    if (!state.selected || !composer?.contains(event.target)) return
    event.preventDefault()
    event.stopImmediatePropagation()
    void submitCustom(composer)
  }

  function onMouseOver(event) {
    const target = event.target
    if (!target) return
    const provBtn = target.closest?.('[data-agy-supplier-provider]')
    if (provBtn) {
      if (state.submenuCloseTimer) { clearTimeout(state.submenuCloseTimer); state.submenuCloseTimer = null }
      const id = provBtn.getAttribute('data-agy-supplier-provider')
      if (state.openSubmenu?.kind !== 'provider' || state.openSubmenu.id !== id) {
        state.openSubmenu = { kind: 'provider', id }
        refreshMenu(true)
        renderSubmenuPortal(provBtn)
      }
      return
    }
    const execBtn = target.closest?.('[data-agy-supplier-exec-trigger]')
    if (execBtn) {
      if (state.submenuCloseTimer) { clearTimeout(state.submenuCloseTimer); state.submenuCloseTimer = null }
      if (state.openSubmenu?.kind !== 'executor') {
        state.openSubmenu = { kind: 'executor' }
        refreshMenu(true)
        renderSubmenuPortal(execBtn)
      }
      return
    }
    if (target.closest?.('[data-agy-supplier-portal]')) {
      if (state.submenuCloseTimer) { clearTimeout(state.submenuCloseTimer); state.submenuCloseTimer = null }
      return
    }
    const panel = target.closest?.('[data-testid="model-selector-panel"]')
    if (panel && state.openSubmenu && !target.closest?.('[data-agy-supplier-menu]')) {
      if (!state.submenuCloseTimer) {
        state.submenuCloseTimer = setTimeout(() => {
          state.submenuCloseTimer = null
          closeSubmenuPortal()
          refreshMenu(true)
        }, 160)
        state.submenuCloseTimer.unref?.()
      }
    }
  }

  function onClick(event) {
    const triggerEffortBtn = event.target.closest?.('[data-agy-supplier-trigger-effort]')
    if (triggerEffortBtn) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      state.effortPopoverOpen = !state.effortPopoverOpen
      applyTrigger()
      renderEffortPortal(triggerEffortBtn)
      return
    }
    if (state.effortPopoverOpen && !event.target.closest?.('[data-agy-supplier-effort-portal]')) {
      state.effortPopoverOpen = false
      applyTrigger()
      renderEffortPortal(null)
    }
    const provBtn = event.target.closest?.('[data-agy-supplier-provider]')
    if (provBtn) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      if (state.submenuCloseTimer) { clearTimeout(state.submenuCloseTimer); state.submenuCloseTimer = null }
      const id = provBtn.getAttribute('data-agy-supplier-provider')
      state.openSubmenu = { kind: 'provider', id }
      refreshMenu(true)
      renderSubmenuPortal(provBtn)
      return
    }
    const execTrigger = event.target.closest?.('[data-agy-supplier-exec-trigger]')
    if (execTrigger) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      if (state.submenuCloseTimer) { clearTimeout(state.submenuCloseTimer); state.submenuCloseTimer = null }
      state.openSubmenu = { kind: 'executor' }
      refreshMenu(true)
      renderSubmenuPortal(execTrigger)
      return
    }
    const execItem = event.target.closest?.('[data-agy-supplier-exec-item]')
    if (execItem) {
      event.preventDefault()
      event.stopImmediatePropagation()
      setOrchestratorExecutor(execItem.getAttribute('data-ref') || '')
      return
    }
    const closeStatus = event.target.closest?.('[data-agy-supplier-close-status]')
    if (closeStatus) {
      event.preventDefault()
      event.stopImmediatePropagation()
      clearLandingStatus()
      return
    }
    const composerSend = event.target.closest?.('[data-agy-supplier-send]')
    if (composerSend) {
      event.preventDefault()
      event.stopImmediatePropagation()
      void submitCustom(findComposer(composerSend))
      return
    }
    const composerStop = event.target.closest?.('[data-agy-supplier-composer-stop]')
    if (composerStop) {
      event.preventDefault()
      event.stopImmediatePropagation()
      stopRequest(composerStop.getAttribute('data-agy-supplier-composer-stop'), composerStop)
      return
    }
    const stop = event.target.closest?.('[data-agy-supplier-stop]')
    if (stop) {
      event.preventDefault()
      event.stopImmediatePropagation()
      stopRequest(stop.getAttribute('data-agy-supplier-stop'), stop)
      return
    }
    const copyUser = event.target.closest?.('[data-agy-supplier-copy-user]')
    if (copyUser) {
      event.preventDefault()
      event.stopImmediatePropagation()
      const id = copyUser.getAttribute('data-agy-supplier-copy-user')
      const turn = readHistory().find(item => item.id === id)
      if (turn?.prompt) {
        void copyTextWithFallback(turn.prompt).then(ok => flashButtonLabel(copyUser, t("已复制"), t("复制失败"), t("复制"), ok))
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
    if (handleSupplierLinkEvent(event)) return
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
      if (turn && (turn.prompt || turn.images?.length)) {
        const model = modelByRef(turn.ref) || state.selected || { ref: turn.ref, label: turn.label }
        const effort = turn.effort ?? state.reasoning ?? ''
        void dispatchPrompt(turn.prompt || '', model, effort, { clearFromComposer: false, images: turn.images || [] })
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
    const variantPillBtn = event.target.closest?.('[data-agy-variant-pill]')
    if (variantPillBtn) {
      event.preventDefault()
      event.stopImmediatePropagation()
      selectAdapterVariant(variantPillBtn.getAttribute('data-provider-id'), variantPillBtn.getAttribute('data-agy-variant-pill'))
      return
    }
    const toggleSettingsBtn = event.target.closest?.('[data-agy-supplier-toggle-settings]')
    if (toggleSettingsBtn) {
      event.preventDefault()
      event.stopImmediatePropagation()
      toggleSettingsFold()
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
      const scope = effort.getAttribute('data-agy-supplier-effort-scope') || ''
      if (scope === 'executor') {
        setOrchestratorExecutorReasoning(effort.getAttribute('data-agy-supplier-effort') || '')
        const anchor = document.querySelector('[data-agy-supplier-exec-trigger]')
        if (state.openSubmenu?.kind === 'executor') renderSubmenuPortal(anchor)
        return
      }
      const fromTriggerPortal = Boolean(effort.closest?.('[data-agy-supplier-effort-portal]'))
      setReasoning(effort.getAttribute('data-agy-supplier-effort') || '')
      if (fromTriggerPortal) {
        state.effortPopoverOpen = false
        applyTrigger()
        renderEffortPortal(null)
      } else if (state.openSubmenu?.kind === 'provider') {
        const anchor = document.querySelector(`[data-agy-supplier-provider="${safeEscape(state.openSubmenu.id)}"]`)
        renderSubmenuPortal(anchor)
      }
      return
    }
    const custom = event.target.closest?.('[data-agy-supplier-item]')
    if (custom) {
      event.preventDefault()
      event.stopImmediatePropagation()
      selectFromMenu(custom.getAttribute('data-ref'))
      closeSubmenuPortal()
      return
    }
    if (state.openSubmenu && !event.target.closest?.('[data-agy-supplier-portal], [data-agy-supplier-menu]')) {
      closeSubmenuPortal()
    }
    if (isNativeModelPanelSelection(event.target)) {
      clearSupplierSelection()
      return
    }
    if (!state.selected) return
    const button = event.target.closest?.('button')
    const composer = findComposer(button || event.target)
    if (!button || !composer?.contains(button)) return
    const testId = button.getAttribute('data-testid') || ''
    if (button.hasAttribute('data-agy-supplier-composer-stop') || /cancel|stop|voice|record|attach/i.test(testId)) return
    const isExplicitSend = testId === 'send-button' || button.getAttribute('type') === 'submit'
    const label = `${button.getAttribute('aria-label') || ''} ${button.getAttribute('data-agy-original-aria-label') || ''} ${button.title || ''} ${testId}`
    if (isExplicitSend || (/send|submit|发送|傳送|gửi|送信|전송/i.test(label) && !/record|voice|mic|dictate|attach|upload|stop|cancel|feedback|queue|schedule|retry|停止|取消|中止|중지|dừng/i.test(label))) {
      event.preventDefault()
      event.stopImmediatePropagation()
      void submitCustom(composer)
    }
  }

  function onInput(event) {
    if (!state.selected) return
    if (findComposer(event.target)?.contains?.(event.target)) syncComposerGenerating()
  }

  function onPopState() {
    syncConversationChange()
  }

  function tick() {
    css()
    applyUpgradeBannerVisibility()
    ensureBindings()
    if (syncConversationChange()) return
    syncWorkspaceToSidecar()
    requestHistoryFromSidecar()
    applyTrigger()
    refreshMenu(false)
    syncNativeModelMarks()
    syncTurns()
    syncComposerGenerating()
  }

  let lastLinkOpen = { url: '', at: 0 }
  function handleSupplierLinkEvent(event, { fromMouseUp = false } = {}) {
    const rawTarget = event.target
    const targetEl = rawTarget?.nodeType === 3 ? rawTarget.parentElement : rawTarget
    if (!targetEl?.closest) return false
    const localLink = targetEl.closest('[data-agy-supplier-file-link], .agy-supplier-body a[href^="file://"], .agy-supplier-body a[href^="FILE://"]')
    const extLink = !localLink ? targetEl.closest('.agy-supplier-body a[data-agy-supplier-ext-link]') : null
    if (!localLink && !extLink) return false
    let url = ''
    let label = ''
    if (localLink) {
      const attr = localLink.getAttribute('data-agy-supplier-file-link')
      url = (attr && attr !== 'true') ? attr : (localLink.getAttribute('href') || '')
      label = String(localLink.textContent || url).trim()
    } else if (extLink && ensureBindings()) {
      const href = extLink.getAttribute('href') || ''
      if (/^https?:\/\//i.test(href)) {
        url = href
        label = String(extLink.textContent || url).trim()
      }
    }
    if (!url) return false
    event.preventDefault()
    event.stopPropagation?.()
    event.stopImmediatePropagation()
    const now = Date.now()
    if (fromMouseUp) {
      try {
        const sel = globalThis.getSelection?.()
        if (sel && sel.isCollapsed === false && String(sel).trim()) return true
      } catch {}
    } else if (lastLinkOpen.url === url && now - lastLinkOpen.at < 400) {
      return true
    }
    lastLinkOpen = { url, at: now }
    if (!ensureBindings()) {
      showLandingStatus(t("供应商标记桥未连接，请重启 Antigravity 让插件 sidecar 完成注入。"), true, { timeoutMs: 4000 })
      return true
    }
    try {
      globalThis.__agySupplierBridge(JSON.stringify({ type: 'openLocalLink', url }))
      showLandingStatus(t("正在打开：{0}", label.slice(0, 48)), false, { timeoutMs: 2500 })
    } catch {}
    return true
  }

  function onMouseUp(event) {
    if (event.button !== 0) return
    handleSupplierLinkEvent(event, { fromMouseUp: true })
  }

  document.addEventListener('keydown', onKeyDown, true)
  document.addEventListener('input', onInput, true)
  document.addEventListener?.('mouseover', onMouseOver, true)
  window.addEventListener?.('mouseup', onMouseUp, true)
  window.addEventListener('click', onClick, true)
  window.addEventListener?.('popstate', onPopState)
  let menuScheduled = false
  let turnsScheduled = false
  let composerScheduled = false
  const scheduleTurnsSync = () => {
    if (turnsScheduled) return
    turnsScheduled = true
    setTimeout(() => { turnsScheduled = false; syncTurns() }, 40)
  }
  const scheduleComposerSync = () => {
    if (composerScheduled) return
    composerScheduled = true
    setTimeout(() => { composerScheduled = false; syncComposerGenerating() }, 30)
  }
  const flushObserverWork = () => {
    state.observerTimer = null
    if (activePendingForConversation() || state.selected) scheduleComposerSync()
    const view = document.querySelector('[data-testid="conversation-view"]')
    if (view) {
      const current = conversationId()
      const histIds = readHistoryIds(historyKeyFor(current))
      if (histIds.length) {
        const thread = findThread()
        const domNativeCount = thread
          ? [...thread.children].filter(el => !el.hasAttribute('data-agy-supplier-turn') && Boolean(el.querySelector?.('[data-testid="user-input-step"]'))).length
          : 0
        const nativeCountChanged = thread && state.lastDomNativeCount.get(current) !== domNativeCount
        const needsSync = !thread || nativeCountChanged || histIds.some(id => {
          const el = document.querySelector(`[data-agy-supplier-turn="${safeEscape(id)}"][data-agy-supplier-conversation="${safeEscape(current)}"]`)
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
  }
  state.observers.push(new MutationObserver(() => {
    syncConversationChange()
    if (state.observerTimer) return
    state.observerTimer = setTimeout(flushObserverWork, 25)
    state.observerTimer.unref?.()
  }))
  state.observers[0].observe(document.documentElement, { childList: true, subtree: true })
  state.timer = setInterval(tick, 1200)
  state.timer.unref?.()
  globalThis.__agySupplier = hostApi
  globalThis.__agySupplierHost = {
    delta: (id, text, convId) => hostApi.delta(id, text, convId),
    reasoning: (id, text, convId) => hostApi.reasoning(id, text, convId),
    toolEvent: (id, ev, convId) => hostApi.toolEvent(id, ev, convId),
    heartbeat: (id, convId, statusText) => hostApi.heartbeat(id, convId, statusText),
    stopped: (id, convId) => hostApi.stopped(id, convId),
    complete: (id, text, convId, trace, meta) => hostApi.complete(id, text, convId, trace, meta),
    error: (id, message, convId) => hostApi.error(id, message, convId),
    hydrateHistory: (convId, turns, selectedRef) => hostApi.hydrateHistory(convId, turns, selectedRef),
  }
  state.lastConversationId = conversationId()
  state.mixConfig = loadMixConfigLocal()
  state.adapterVariants = loadAdapterVariantsLocal()
  state.uiFold = loadUiFoldLocal()
  state.selected = loadSelection()
  const initVarUi = selectionVariantConfig(state.selected)
  if (initVarUi && state.selected?.providerId) {
    const { variantId } = parseVariantModelSlug(state.selected.model, initVarUi.variantSelector?.autoId)
    if (variantId) state.adapterVariants[state.selected.providerId] = variantId
  }
  state.reasoning = loadReasoning(state.selected?.ref)
  applyUpgradeBannerVisibility()
  reconcileStalePending(state.lastConversationId)
  tick()
  return { ok: true, version: VERSION, models: allModels().length }
})
