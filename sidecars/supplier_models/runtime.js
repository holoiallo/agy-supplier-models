(({ createNativeConversation, createNativeMetrics, locale, setting, t, diagnostic, runtimeHash = '' }) => {
  const VERSION = '1.8.0'
  if (globalThis.__agySupplier?.version === VERSION && globalThis.__agySupplier.locale === locale && globalThis.__agySupplier.localeSetting === setting && (!runtimeHash || globalThis.__agySupplier.runtimeHash === runtimeHash)) { globalThis.__agySupplier.ping?.(); return 'already-installed' }
  globalThis.__agySupplier?.dispose?.()

  const MIX_KEY = 'agySupplierMixConfig'
  const LAST_SELECTION_KEY = 'agySupplierLastSelection'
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
    uiState: { lastSelection: '', selections: {}, reasoning: {} },
    bridgeReady: false,
    creating: false,
    openSubmenu: null,
    submenuCloseTimer: null,
    effortPopoverOpen: false,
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
  const allModels = () => state.catalog.flatMap(p => (p.models || []).map(m => ({ ...m, providerId: p.id, providerName: p.name })))
  const modelByRef = ref => allModels().find(m => m.ref === ref) || null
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

  // Read the permission preset (e.g. Turbo) the user chose for the current conversation from the native UI state.
  function resolveSessionPermissions(anchor) {
    const PRESET_RE = /^AGENT_PERMISSION_PRESET_[A-Z_]+$/
    const POLICY_RE = /^AGENT_SETTING_POLICY_[A-Z_]+$/
    const scan = root => {
      if (!root || typeof root !== 'object') return null
      const out = { permissionPreset: '', nonWorkspaceFileAccessPolicy: '' }
      const seen = new Set()
      const queue = [[root, 0]]
      let visited = 0
      while (queue.length && visited < 4000) {
        const [node, depth] = queue.shift()
        if (!node || typeof node !== 'object' || seen.has(node)) continue
        seen.add(node)
        visited++
        let keys = []
        try { keys = Object.keys(node) } catch { continue }
        for (const key of keys) {
          let val
          try { val = node[key] } catch { continue }
          if (typeof val === 'string') {
            if (!out.permissionPreset && /permissionPreset/i.test(key) && PRESET_RE.test(val)) out.permissionPreset = val
            else if (!out.nonWorkspaceFileAccessPolicy && /nonWorkspaceFileAccessPolicy/i.test(key) && POLICY_RE.test(val)) out.nonWorkspaceFileAccessPolicy = val
          } else if (val && typeof val === 'object' && depth < 6) {
            const isDom = typeof Node !== 'undefined' && val instanceof Node
            if (!isDom) queue.push([val, depth + 1])
          }
        }
        if (out.permissionPreset && out.nonWorkspaceFileAccessPolicy) break
      }
      return out.permissionPreset || out.nonWorkspaceFileAccessPolicy ? out : null
    }
    try {
      const found = scan(nativeAgentState())
      if (found) return found
    } catch {}
    try {
      const store = fiberValue(anchor || findComposer(), v => typeof v?.store?.getState === 'function')?.store
      const found = scan(store?.getState?.())
      if (found) return found
    } catch {}
    return null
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
        || readHistory().length || collectNativeDialog().length) return
      localStorage.setItem(selectionKeyFor(id), model.ref)
      syncUiStateToSidecar({ conversationId: id, selectedRef: model.ref })
      state.selected = model
      nativeMetrics.refresh()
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
    nativeMetrics.refresh()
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
    nativeMetrics.refresh()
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
  // LocalStorage is only a cache; quota pressure must not truncate the next disk save.
  const overflow = new Map()
  let activeHistory
  function readHistory(key = historyKey()) {
    if (overflow.has(key)) return JSON.parse(overflow.get(key))
    try {
      const value = JSON.parse(localStorage.getItem(key) || '[]')
      return Array.isArray(value) ? value.filter(x => x && typeof x === 'object') : []
    } catch { return [] }
  }
  function writeHistory(history, key = historyKey(), { syncDisk = true } = {}) {
    if (activeHistory?.key === key) activeHistory = null
    const compact = history.map(turn => {
      if (!turn || typeof turn !== 'object' || !Array.isArray(turn.images) || !turn.images.length) return turn
      const { images, ...rest } = turn
      return { ...rest, imageCount: images.length }
    })
    try {
      localStorage.setItem(key, JSON.stringify(compact))
      overflow.delete(key)
    } catch {
      overflow.set(key, JSON.stringify(compact))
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
        ...(exec ? { orchestratorExecutor: exec } : {}),
        ...(execEffort ? { orchestratorExecutorReasoning: execEffort } : {}),
      }
    } catch {
      return { blindReviewMix: false, swarmMix: false, chatToolsMode: 'web_readonly' }
    }
  }
  function saveMixConfigLocal(cfg) {
    const mode = CHAT_TOOLS.some(t => t.value === cfg?.chatToolsMode) ? cfg.chatToolsMode : (state.mixConfig?.chatToolsMode || 'web_readonly')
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
      ...(exec ? { orchestratorExecutor: exec } : {}),
      ...(execEffort ? { orchestratorExecutorReasoning: execEffort } : {}),
    }
    state.mixConfig = next
    try { localStorage.setItem(MIX_KEY, JSON.stringify(next)) } catch {}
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
    if (key !== 'blindReviewMix' && key !== 'swarmMix') return
    const next = saveMixConfigLocal({ ...state.mixConfig, [key]: !state.mixConfig[key] })
    try { globalThis.__agySupplierBridge?.(JSON.stringify({ type: 'setMixConfig', ...next })) } catch {}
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

  function css() {
    if (document.getElementById('agy-supplier-style')) return
    const style = document.createElement('style')
    style.id = 'agy-supplier-style'
    style.textContent = `
      [data-agy-supplier-following] > button.agy-scroll-bottom{visibility:hidden!important;opacity:0!important;pointer-events:none!important;transition:none!important}
      [data-agy-supplier-active="true"]{font-size:0!important;gap:0!important}
      [data-agy-supplier-active="true"] > *:not(.agy-supplier-selected-label){display:none!important}
      [data-agy-supplier-mix-on="true"]:not([data-agy-supplier-active="true"]){position:relative}
      [data-agy-supplier-mix-on="true"]:not([data-agy-supplier-active="true"])::after{content:'';position:absolute;top:2px;right:2px;width:6px;height:6px;border-radius:50%;background:#16a34a;border:1px solid var(--card,var(--background,#fff));pointer-events:none}
      .agy-supplier-selected-label{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:260px;font-size:13px!important;line-height:18px!important;font-weight:500}
      .agy-supplier-selected-label b{width:6px;height:6px;border-radius:50%;background:#16a34a;flex:none}
      .agy-supplier-selected-label span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .agy-supplier-selected-label span::after{content:attr(data-agy-label)}
      .agy-supplier-selected-label em{font-style:normal;font-weight:400;font-size:12px;color:var(--muted-foreground,#71717a);white-space:nowrap;flex:none}
      .agy-supplier-selected-label em:not([data-agy-effort]){display:none}
      .agy-supplier-selected-label em::after{content:attr(data-agy-effort)}
      .agy-supplier-chevron{display:inline-block;width:6px;height:6px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(45deg) translateY(-1.5px);opacity:.65;flex:none;margin-left:1px}
      [data-agy-supplier-menu]{border-top:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 12%,transparent));margin-top:4px;padding:6px 4px 8px;display:flex;flex-direction:column;gap:2px;min-height:0}
      [data-agy-supplier-menu][data-agy-supplier-scroll="self"]{overflow-y:auto;max-height:min(44vh,340px);overscroll-behavior:contain;flex:0 1 auto}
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
      [data-agy-supplier-status]{position:fixed;left:50%;bottom:152px;transform:translateX(-50%);z-index:80;max-width:min(540px,90vw);padding:9px 12px;border-radius:10px;border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 18%,transparent));background:var(--card,var(--popover,#fff));color:var(--foreground,#18181b);font-size:12px;line-height:18px;box-shadow:0 8px 24px rgba(0,0,0,.14);display:flex;align-items:center;gap:8px}
      [data-agy-supplier-status]::before{content:'';width:7px;height:7px;border-radius:50%;background:#16a34a;flex:none}
      [data-agy-supplier-status][data-error]::before{background:#dc2626}
      .agy-supplier-status-text{flex:1;min-width:0}
      .agy-supplier-status-close{appearance:none;border:0;background:transparent;color:var(--muted-foreground,#71717a);cursor:pointer;font-size:14px;line-height:1;padding:0 2px;flex:none}
      .agy-supplier-status-close:hover{color:var(--foreground,inherit)}
      @media (prefers-reduced-motion: reduce){
        [data-agy-supplier-menu] .agy-sup-mix-row,[data-agy-supplier-menu] .agy-sup-switch,[data-agy-supplier-menu] .agy-sup-switch-thumb,[data-agy-supplier-chat-tools],[data-agy-supplier-effort],[data-agy-supplier-item]{transition:none!important;animation:none!important}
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

  // Polling also repairs controls replaced by the host. Compare the live DOM,
  // not just the previous selection, to avoid mutations while nothing changed.
  function setAttrIfChanged(element, name, value) {
    if (element.getAttribute(name) !== value) element.setAttribute(name, value)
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
      if (mixOn) setAttrIfChanged(trigger, 'data-agy-supplier-mix-on', 'true')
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
    setAttrIfChanged(trigger, 'data-agy-supplier-active', 'true')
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
    const conciseLabel = (selected.providerName && selected.model && selected.providerName.toLowerCase() === selected.model.toLowerCase())
      ? selected.model
      : selected.label
    const labelSpan = label.querySelector('span')
    if (labelSpan.textContent) labelSpan.textContent = ''
    setAttrIfChanged(labelSpan, 'data-agy-label', conciseLabel)
    const effortEl = label.querySelector('em')
    if (effortEl) {
      if (effortEl.textContent) effortEl.textContent = ''
      effortEl.removeAttribute('data-agy-effort')
    }
    const effortOptions = effortsForModel(selected)
    if (!effortOptions.length) {
      existingEffortPill?.remove()
      state.effortPopoverOpen = false
      renderEffortPortal(null)
      parent?.removeAttribute?.('data-agy-supplier-effort-host')
      setAttrIfChanged(trigger, 'aria-label', t("Select model, current: {0}{1}", selected.label, ''))
      setAttrIfChanged(trigger, 'title', t("外接模型：{0}", selected.label))
      return
    }
    if (parent) {
      setAttrIfChanged(parent, 'data-agy-supplier-effort-host', 'true')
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
      const effortText = `${effortLabel(activeEffort)} ▾`
      if (pill.textContent !== effortText) pill.textContent = effortText
      setAttrIfChanged(pill, 'title', `${t("思考深度")} · ${t("点击切换思考深度")}`)
      setAttrIfChanged(pill, 'aria-expanded', state.effortPopoverOpen ? 'true' : 'false')
    }
    const activeEffort = normalizeEffortForModel(state.reasoning, selected)
    setAttrIfChanged(trigger, 'aria-label', t("Select model, current: {0}{1}", selected.label, activeEffort ? t(", reasoning {0}", effortLabel(activeEffort)) : ''))
    setAttrIfChanged(trigger, 'title', t("外接模型：{0} · 思考深度：{1}", selected.label, effortLabel(activeEffort)))
  }

  function syncNativeModelMarks() {
    const panel = document.querySelector('[data-testid="model-selector-panel"]')
    if (!panel) return
    for (const row of panel.querySelectorAll('[role="menuitem"]:not([data-agy-supplier-item]), [role="menuitemradio"]:not([data-agy-supplier-item])')) {
      const check = row.querySelector('svg path[d^="M382-339.38"]')?.closest('span')
        || (row.getAttribute('aria-checked') === 'true' ? row.querySelector('svg')?.closest('span') : null)
      if (!check) continue
      if (state.selected) setAttrIfChanged(check, 'data-agy-supplier-suppress-native-check', '')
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
        if (!p.models?.length) continue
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
    const signature = JSON.stringify([state.catalog, state.selected?.ref || '', activeEffort, state.pendingReasoning, state.mixConfig, openKey])
    if (section && section.parentElement !== scroll) {
      scroll.appendChild(section)
    }
    if (section) {
      setAttrIfChanged(section, 'data-agy-supplier-scroll', selfScroll ? 'self' : 'host')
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

    if (!state.catalog.length) {
      const empty = document.createElement('div')
      empty.setAttribute('data-agy-supplier-empty', '')
      empty.textContent = t("暂无外接模型，请先在 Powertools → 高级功能中添加，或编辑 ~/.gemini/antigravity/plugin_data/agy-supplier-models/config.json。")
      section.appendChild(empty)
    } else {
      for (const provider of state.catalog) {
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
    section.appendChild(mixBox)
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

  function redactToolText(value) {
    let text = String(value ?? '')
    text = text.replace(/((?:api[_-]?key|token|secret|password|cookie|authorization)\s*[:=]\s*)([^\s,;]+)/gi, '$1<REDACTED>')
    text = text.replace(/([?&](?:key|token|secret|password|sig|signature)=)([^&\s]+)/gi, '$1<REDACTED>')
    return text.length > 4000 ? `${text.slice(0, 4000)}\n…（已截断）` : text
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
      const px = `${size}px`
      if (btn.style.width !== px) btn.style.width = px
      if (btn.style.height !== px) btn.style.height = px
    }
    for (const target of targets) setAttrIfChanged(target, 'data-agy-supplier-hidden-anchor', 'true')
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
      setAttrIfChanged(btn, 'data-agy-supplier-floating', 'true')
      setAttrIfChanged(composer, 'data-agy-supplier-has-floating', 'true')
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
          if (ox > 4 && oy > 4) setAttrIfChanged(other, 'data-agy-supplier-hidden-anchor', 'true')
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
        setAttrIfChanged(composer, 'data-agy-supplier-generating', 'true')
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
        setAttrIfChanged(stopBtn, 'data-agy-supplier-composer-stop', activeId)
        mountComposerAction(composer, stopBtn, findComposerActionAnchor(composer))
        continue
      }
      composer.removeAttribute('data-agy-supplier-generating')
      existingStop?.remove()
      const nativeSend = findSendButton(composer)
      const nativeDisabled = Boolean(nativeSend && (nativeSend.disabled || nativeSend.getAttribute('aria-disabled') === 'true'))
      if (state.selected && isPrimary && nativeDisabled && hasComposerInput(composer)) {
        setAttrIfChanged(composer, 'data-agy-supplier-override-send', 'true')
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
    const compStop = buttonEl || document.querySelector(`[data-agy-supplier-composer-stop="${safeEscape(id)}"]`)
    if (compStop) compStop.disabled = true
    nativeMetrics.report(convId, id, 'canceled')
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
    nativeMetrics.refresh()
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

  const nativeMetrics = createNativeMetrics({ state, conversationId, modelByRef,
    history: () => activeHistory?.key === historyKey() ? activeHistory.turns : readHistory() })

  const nativeConversation = createNativeConversation({
    composer: findComposer, service: nativeService, conversationId, history: readHistory,
    redact: redactToolText, refresh: () => syncTurns(true),
  })
  function syncTurns(force = true, sent = false) {
    try {
      nativeConversation.connect()
      const key = historyKey()
      if (activeHistory?.key !== key) activeHistory = { key, turns: readHistory(key) }
      const turns = activeHistory.turns.map(turn => turn.pending ? state.liveTurns.get(turn.id)?.turn || turn : turn)
      return nativeConversation.sync(turns, force, sent)
    } catch {
      return false
    }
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

  function collectContext(prompt, native, anchor) {
    const slice = nativeAgentState()?.trajectorySlice
    const validTurns = readHistory()
      .filter(t => (slice ? nativeConversation.compatible(t, slice) : !t.trajectoryId || t.trajectoryId === anchor.trajectoryId) && !t.pending && String(t.prompt || '').trim() && (
        Boolean(String(t.answer || '').trim())
        || (Array.isArray(t.tools) && t.tools.length > 0)
        || Boolean(t.error)
      ))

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

  function queueStreamPaint(requestId, live) {
    if (live.paintQueued || live.convId !== conversationId()) return
    live.paintQueued = true
    const paint = () => {
      live.paintQueued = false
      if (state.liveTurns.get(requestId) !== live || live.convId !== conversationId()) return
      syncTurns()
    }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(paint)
    else paint()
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
    if (!turn) { nativeMetrics.report(targetConvId, id, 'canceled'); return }
    const live = state.liveTurns.get(id)
    if (live && live.convId === targetConvId) {
      if (live?.turn?.metrics) turn.metrics = live.turn.metrics
      if (live?.turn?.trace && !('trace' in patch)) turn.trace = live.turn.trace
      if (live?.turn?.answer && !('answer' in patch)) turn.answer = live.turn.answer
      if (live.turn.steps?.length) {
        // A provider may replace the partial output with a final-only snapshot.
        const prefix = (live.turn.answer || '').slice(0, live.turn.steps.at(-1).answerEnd)
        if (patch.answer != null && !patch.answer.startsWith(prefix)) patch.answer = prefix + patch.answer
        turn.steps = live.turn.steps
      }
      if (Array.isArray(live?.turn?.tools) && !('tools' in patch)) turn.tools = live.turn.tools
    }
    Object.assign(turn, patch)
    if (!turn.pending && Array.isArray(turn.tools)) {
      for (const tool of turn.tools) if (tool.status === 'running') tool.status = turn.error ? 'error' : 'stopped'
    }
    writeHistory(history, key)
    const visible = targetConvId === conversationId()
    if (visible) nativeMetrics.refresh(!turn.pending)
    const rendered = visible && syncTurns()
    if (!turn.pending) {
      const outcome = turn.error ? 'error' : turn.stopped || !rendered || !turn.answer?.trim() ? 'canceled' : 'completed'
      nativeMetrics.report(targetConvId, id, outcome)
    }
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
      if (!syncTurns(false) || activePendingForConversation()) {
        showLandingStatus('原生会话尚未就绪或正在执行，未发送供应商请求。', true)
        return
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

    const nativeSnapshot = await collectNativeDialogFull()
    if (conversationId() !== targetConvId || !syncTurns(false) || activePendingForConversation()) return
    const anchor = nativeConversation.anchor()
    if (!anchor) return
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
      ...anchor,
      nativeCountAtSend: nativeSnapshot.length,
      pending: true,
    }
    history.push(turn)
    writeHistory(history, key)

    state.pending.add(id)
    state.requestConversations.set(id, targetConvId)
    state.liveTurns.set(id, { convId: targetConvId, turn: { ...turn }, startedAt: now, thinkStartAt: 0, lastWrite: now })
    if (!syncTurns(true, true)) {
      state.pending.delete(id)
      state.requestConversations.delete(id)
      state.liveTurns.delete(id)
      writeHistory(history.slice(0, -1), key)
      showLandingStatus('原生会话渲染失败，未发送供应商请求。', true)
      return
    }
    nativeMetrics.report(targetConvId, id, 'started')
    nativeMetrics.refresh()
    if (clearFromComposer) {
      const ed = findEditor(composer) || findEditor()
      if (ed) clearEditor(ed)
      if (totalImages) clearComposerAttachments(composer)
    }
    touchWatchdog(id, targetConvId)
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
    const contextMessages = collectContext(prompt, nativeSnapshot, anchor)
    if (totalImages && !prompt) {
      contextMessages.push({ role: 'user', content: '', ...(images.length ? { images } : {}) })
    } else if (images.length && contextMessages.length) {
      contextMessages[contextMessages.length - 1] = { ...contextMessages[contextMessages.length - 1], images }
    }
    const activeWorkspaceUri = resolveActiveWorkspaceUri(composer)
    const sessionPermissions = resolveSessionPermissions(composer)
    const payload = {
      type: 'complete',
      requestId: id,
      conversationId: targetConvId,
      ref: selected.ref,
      reasoning,
      locale,
      ...(activeWorkspaceUri ? { cwd: activeWorkspaceUri } : {}),
      ...(sessionPermissions ? { sessionPermissions } : {}),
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
      nativeMetrics.refresh()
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
      nativeMetrics.refresh()
      requestHistoryFromSidecar(conversationId())
      void inheritForEmptyConversation()
      return true
    },
    metrics(id, cid, index, sample) {
      const live = state.liveTurns.get(id)
      if (!live || live.convId !== cid || !state.pending.has(id) || !Number.isSafeInteger(index) || index < 0 || index >= 500) return false
      const list = live.turn.metrics ||= []
      if (index > list.length || !Number.isFinite(sample?.input) || !Number.isFinite(sample?.output)) return false
      // Retain the last measured split while a tool follow-up is in flight.
      if (index > 0) {
        const prior = list.slice(0, index).findLast(m => m.input > 0 && (!m.estimated || m.inputConfirmed))
        if (!sample.estimated || sample.inputConfirmed) { if (prior) delete prior.breakdown }
        if (list[index - 1] !== prior) delete list[index - 1]?.breakdown
      }
      list[index] = sample
      if (!sample.estimated) flushLiveTurn(id)
      if (cid === conversationId()) nativeMetrics.refresh(false)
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
        nativeMetrics.refresh()
        syncComposerGenerating()
      }
      return true
    },
    delta(requestId, text, convId) {
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      let live = state.liveTurns.get(requestId)
      if (!live) {
        const stored = readHistory(historyKeyFor(targetConvId)).find(t => t.id === requestId)
        if (!stored?.pending || !state.pending.has(requestId)) return false
        live = { convId: targetConvId, turn: { ...stored }, lastWrite: 0 }
        state.liveTurns.set(requestId, live)
      }
      if (live.thinkStartAt && !live.roundThinkMs) {
        live.turn.thinkMs = live.roundThinkMs = Math.max(1, Date.now() - live.thinkStartAt)
      }
      live.turn.answer = `${live.turn.answer || ''}${text || ''}`
      touchWatchdog(requestId, targetConvId)
      if (Date.now() - live.lastWrite >= 400) flushLiveTurn(requestId)
      queueStreamPaint(requestId, live)
      return true
    },
    reasoning(requestId, text, convId) {
      if (!text) return false
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      let live = state.liveTurns.get(requestId)
      if (!live) {
        const stored = readHistory(historyKeyFor(targetConvId)).find(t => t.id === requestId)
        if (!stored?.pending || !state.pending.has(requestId)) return false
        live = { convId: targetConvId, turn: { ...stored }, lastWrite: 0 }
        state.liveTurns.set(requestId, live)
      }
      if (!live.thinkStartAt) live.thinkStartAt = Date.now()
      live.turn.trace = `${live.turn.trace || ''}${text}`
      touchWatchdog(requestId, targetConvId)
      if (Date.now() - live.lastWrite >= 400) flushLiveTurn(requestId)
      return true
    },
    toolEvent(requestId, ev, convId) {
      if (!ev || !ev.name) return false
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      let live = state.liveTurns.get(requestId)
      if (!live) {
        const stored = readHistory(historyKeyFor(targetConvId)).find(t => t.id === requestId)
        if (!stored?.pending || !state.pending.has(requestId)) return false
        live = { convId: targetConvId, turn: { ...stored }, lastWrite: 0 }
        state.liveTurns.set(requestId, live)
      }
      const list = Array.isArray(live.turn.tools) ? [...live.turn.tools] : []
      const idx = list.findIndex(item => item.id === ev.id)
      const now = Date.now()
      const steps = live.turn.steps ||= []
      let step = steps.at(-1)
      const fresh = idx < 0 && (!step || step.round !== ev.round ||
        step.answerEnd !== (live.turn.answer || '').length || step.traceEnd !== (live.turn.trace || '').length)
      if (fresh) {
        step = { round: ev.round, end: list.length, answerEnd: (live.turn.answer || '').length,
          traceEnd: (live.turn.trace || '').length, thinkMs: live.roundThinkMs || (live.thinkStartAt ? Math.max(1, now - live.thinkStartAt) : 0) }
        steps.push(step)
        live.roundThinkMs = 0
        live.turn.thinkMs = 0
        live.thinkStartAt = 0
      }
      if (idx >= 0) list[idx] = { ...list[idx], ...ev, elapsedMs: now - (list[idx].startedAt || now) }
      else {
        list.push({ ...ev, startedAt: now })
        step.end = list.length
      }
      live.turn.tools = list
      touchWatchdog(requestId, targetConvId)
      if (fresh || Date.now() - live.lastWrite >= 400) flushLiveTurn(requestId)
      queueStreamPaint(requestId, live)
      return true
    },
    heartbeat(requestId, convId, statusText = '') {
      if (!state.pending.has(requestId)) return false
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      touchWatchdog(requestId, targetConvId)
      const live = state.liveTurns.get(requestId)
      if (statusText && live && !live.turn.answer) {
        live.turn.progress = diagnostic(statusText)
        queueStreamPaint(requestId, live)
      }
      return true
    },
    complete(requestId, text, convId, trace) {
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      const live = state.liveTurns.get(requestId)
      if (!state.pending.has(requestId) && !live) return false
      state.pending.delete(requestId)
      state.requestConversations.delete(requestId)
      clearRequestTimers(requestId)
      const now = Date.now()
      const storedAt = live?.startedAt || live?.turn?.at || readHistory(historyKeyFor(targetConvId)).find(t => t.id === requestId)?.at || now
      const patch = { answer: text || '', pending: false, error: null, stopped: false, durationMs: Math.max(0, now - storedAt) }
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
    state() {
      return { version: VERSION, handoff: { ...nativeConversation.stats }, conversationId: conversationId(), selected: state.selected, reasoning: state.reasoning, pendingReasoning: state.pendingReasoning, mixConfig: { ...state.mixConfig }, models: allModels().length, pending: [...state.pending], bridgeReady: state.bridgeReady, creating: state.creating }
    },
    metricsHeartbeat: nativeMetrics.heartbeat,
    ping() { ensureBindings(); return true },
    dispose() {
      clearInterval(state.timer)
      if (state.observerTimer) { clearTimeout(state.observerTimer); state.observerTimer = null }
      if (state.landingTimer) { clearTimeout(state.landingTimer); state.landingTimer = null }
      nativeMetrics.dispose()
      nativeConversation.dispose()
      for (const t of state.historySyncTimers.values()) clearTimeout(t)
      state.historySyncTimers.clear()
      for (const id of [...state.stopTimers.keys()]) clearRequestTimers(id)
      for (const observer of state.observers) observer.disconnect()
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('input', onInput, true)
      document.removeEventListener?.('mouseover', onMouseOver, true)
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
      document.querySelectorAll('[data-agy-supplier-menu],[data-agy-supplier-portal],[data-agy-supplier-effort-portal],[data-agy-supplier-trigger-effort],[data-agy-supplier-status],[data-agy-supplier-composer-stop],[data-agy-supplier-send],#agy-supplier-style').forEach(el => el.remove())
      delete globalThis.__agySupplier
      delete globalThis.__agySupplierHost
    },
  }

  function isNativeModelPanelSelection(target) {
    if (!target || target.closest?.('[data-agy-supplier-menu], [data-agy-supplier-portal], [data-agy-supplier-effort-portal], [data-agy-supplier-trigger-effort]')) return false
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
    const action = event.target.closest?.('[data-testid="revert-button"], [data-testid="agy-edit-message"], [data-testid="cascade-system-message-toolbar"] button')
    const copy = /^(复制|copy|sao chép)$/i.test(action?.getAttribute('aria-label') || '')
    if (action && !copy && nativeConversation.isDisplayAction(action)) {
      event.preventDefault()
      event.stopImmediatePropagation()
      showLandingStatus('供应商回合仅在本机展示，不支持官方回退、编辑或分支操作。', true)
      return
    }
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
    ensureBindings()
    if (syncConversationChange()) return
    syncWorkspaceToSidecar()
    requestHistoryFromSidecar()
    applyTrigger()
    refreshMenu(false)
    syncNativeModelMarks()
    syncTurns(false)
    syncComposerGenerating()
  }

  document.addEventListener('keydown', onKeyDown, true)
  document.addEventListener('input', onInput, true)
  document.addEventListener?.('mouseover', onMouseOver, true)
  window.addEventListener('click', onClick, true)
  window.addEventListener?.('popstate', onPopState)
  let menuScheduled = false
  let composerScheduled = false
  const scheduleComposerSync = () => {
    if (composerScheduled) return
    composerScheduled = true
    setTimeout(() => { composerScheduled = false; syncComposerGenerating() }, 30)
  }
  const flushObserverWork = () => {
    state.observerTimer = null
    if (activePendingForConversation() || state.selected) scheduleComposerSync()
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
    metrics: (id, cid, index, sample) => hostApi.metrics(id, cid, index, sample),
    delta: (id, text, convId) => hostApi.delta(id, text, convId),
    reasoning: (id, text, convId) => hostApi.reasoning(id, text, convId),
    toolEvent: (id, ev, convId) => hostApi.toolEvent(id, ev, convId),
    heartbeat: (id, convId, statusText) => hostApi.heartbeat(id, convId, statusText),
    stopped: (id, convId) => hostApi.stopped(id, convId),
    complete: (id, text, convId, trace) => hostApi.complete(id, text, convId, trace),
    error: (id, message, convId) => hostApi.error(id, message, convId),
    hydrateHistory: (convId, turns, selectedRef) => hostApi.hydrateHistory(convId, turns, selectedRef),
  }
  state.lastConversationId = conversationId()
  state.mixConfig = loadMixConfigLocal()
  state.selected = loadSelection()
  state.reasoning = loadReasoning(state.selected?.ref)
  reconcileStalePending(state.lastConversationId)
  tick()
  return { ok: true, version: VERSION, models: allModels().length }
})
