import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { compactTurns } from '../history_store.mjs'
import util from 'node:util'
import vm from 'node:vm'

import { renderSupplierRuntime } from '../i18n.mjs'

it('ships no legacy message controls or tool styles alongside the native renderer', () => {
  const runtime = renderSupplierRuntime()
  assert.doesNotMatch(runtime, /data-agy-supplier-(?:thread|turn|stop|hide-empty)\b|\.agy-supplier-tool(?:s|-)\b|openLocalLink/)
})

class FakeElement {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase()
    this.ownerDocument = doc
    this.parentElement = null
    this.children = []
    this.attrs = new Map()
    this.style = {}
    this._textContent = ''
    this._innerHTML = ''
    this.scrollTop = 0
    this.scrollHeight = 100
    this.clientHeight = 100
    this.disabled = false
    this.type = ''
    this.open = false
    this.value = ''
  }
  get id() { return this.attrs.get('id') || '' }
  set id(v) { this.attrs.set('id', String(v)) }
  get className() { return this.attrs.get('class') || '' }
  set className(v) { this.attrs.set('class', String(v)) }
  get title() { return this.attrs.get('title') || '' }
  set title(v) { this.attrs.set('title', String(v)) }
  get textContent() {
    if (this.children.length) return this.children.map(c => c.textContent).join('')
    return this._textContent
  }
  set textContent(v) {
    this.children = []
    this._innerHTML = ''
    const str = String(v ?? '')
    this._textContent = str
    if (str) this.appendChild(new FakeTextNode(str))
  }
  get firstChild() { return this.children[0] ?? null }
  get innerText() { return this.textContent }
  set innerText(v) { this.textContent = v }
  get innerHTML() { return this._innerHTML }
  set innerHTML(v) { this._innerHTML = String(v ?? ''); this.children = []; this._textContent = '' }
  setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'open') this.open = true }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null }
  hasAttribute(k) { return this.attrs.has(k) }
  removeAttribute(k) { this.attrs.delete(k); if (k === 'open') this.open = false }
  appendChild(child) {
    if (child.parentElement) child.remove()
    child.parentElement = this
    this.children.push(child)
    return child
  }
  append(...nodes) { for (const n of nodes) if (n) this.appendChild(n) }
  insertBefore(child, ref) {
    if (child.parentElement) child.remove()
    child.parentElement = this
    const idx = ref ? this.children.indexOf(ref) : -1
    if (idx === -1) this.children.push(child)
    else this.children.splice(idx, 0, child)
    return child
  }
  prepend(...nodes) {
    for (let i = nodes.length - 1; i >= 0; i--) {
      if (nodes[i]) this.insertBefore(nodes[i], this.children[0] || null)
    }
  }
  remove() {
    if (!this.parentElement) return
    const i = this.parentElement.children.indexOf(this)
    if (i >= 0) this.parentElement.children.splice(i, 1)
    this.parentElement = null
  }
  replaceWith(node) {
    if (!this.parentElement) return
    const p = this.parentElement
    const i = p.children.indexOf(this)
    if (node.parentElement) node.remove()
    node.parentElement = p
    p.children[i] = node
    this.parentElement = null
  }
  replaceChildren(...nodes) {
    for (const c of this.children) c.parentElement = null
    this.children = []
    this.append(...nodes)
  }
  contains(node) {
    for (let n = node; n; n = n.parentElement) if (n === this) return true
    return false
  }
  matches(sel) {
    return sel.split(',').some(s => matchSimple(this, s.trim()))
  }
  closest(sel) {
    for (let n = this; n; n = n.parentElement) if (n.matches(sel)) return n
    return null
  }
  querySelectorAll(sel) {
    const out = []
    const walk = node => {
      for (const c of node.children) {
        if (matchSelector(c, sel, this)) out.push(c)
        walk(c)
      }
    }
    walk(this)
    return out
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null }
  click() {}
  focus() {}
  select() {}
  dispatchEvent() { return true }
  [util.inspect.custom]() { return `<${this.tagName.toLowerCase()}>` }
}

class FakeTextNode {
  constructor(text) { this._text = String(text ?? ''); this.parentElement = null; this.children = [] }
  get length() { return this._text.length }
  appendData(text) { this._text += text }
  get textContent() { return this._text }
  matches() { return false }
  closest() { return null }
  [util.inspect.custom]() { return `#text(${JSON.stringify(this._text.slice(0, 30))})` }
  remove() {
    if (!this.parentElement) return
    const i = this.parentElement.children.indexOf(this)
    if (i >= 0) this.parentElement.children.splice(i, 1)
    this.parentElement = null
  }
}

function matchSingle(el, part) {
  if (!part || part === '*') return true
  if (!(el instanceof FakeElement)) return false
  let rest = part
  const notMatch = rest.match(/:not\(([^)]+)\)/)
  if (notMatch) {
    if (matchSingle(el, notMatch[1])) return false
    rest = rest.replace(notMatch[0], '')
  }
  const tagM = rest.match(/^([a-zA-Z0-9_-]+)/)
  if (tagM) {
    if (el.tagName !== tagM[1].toUpperCase()) return false
    rest = rest.slice(tagM[0].length)
  }
  const idM = rest.match(/#([a-zA-Z0-9_-]+)/)
  if (idM) {
    if (el.id !== idM[1]) return false
    rest = rest.replace(idM[0], '')
  }
  const attrRe = /\[([a-zA-Z0-9_-]+)(?:(\*?=)"([^"]*)")?\]/g
  let m
  while ((m = attrRe.exec(rest)) !== null) {
    const [, k, op, v] = m
    if (v === undefined) { if (!el.hasAttribute(k)) return false }
    else if (op === '*=') { if (!(el.getAttribute(k) || '').includes(v)) return false }
    else { if (el.getAttribute(k) !== v) return false }
  }
  rest = rest.replace(attrRe, '')
  const clsRe = /\.([a-zA-Z0-9_-]+)/g
  while ((m = clsRe.exec(rest)) !== null) {
    const classes = el.className.split(/\s+/).filter(Boolean)
    if (!classes.includes(m[1])) return false
  }
  return true
}

function matchSimple(el, sel) {
  const parts = sel.split(/\s+/).filter(Boolean)
  if (parts.length === 1) return matchSingle(el, parts[0])
  if (!matchSingle(el, parts[parts.length - 1])) return false
  let cur = el.parentElement
  for (let i = parts.length - 2; i >= 0; i--) {
    let found = false
    while (cur) {
      if (matchSingle(cur, parts[i])) { found = true; cur = cur.parentElement; break }
      cur = cur.parentElement
    }
    if (!found) return false
  }
  return true
}

function matchSelector(el, sel, scope) {
  return sel.split(',').some(s => {
    s = s.trim()
    if (s.startsWith(':scope > ')) {
      return el.parentElement === scope && matchSimple(el, s.slice(9).trim())
    }
    return matchSimple(el, s)
  })
}

function createHarness({ metrics, activity, seedLocalStorage = {}, initialPath = '/c/convA', preferredLocale, browserLocale } = {}) {
  const store = new Map(Object.entries(seedLocalStorage))
  let setItemCount = 0
  const localStorage = {
    getItem: k => store.has(k) ? store.get(k) : null,
    setItem: (k, v) => { setItemCount++; store.set(k, String(v)) },
    removeItem: k => store.delete(k),
    getSetItemCount: () => setItemCount,
    resetSetItemCount: () => { setItemCount = 0 },
  }
  const listeners = { doc: [], win: [] }
  const doc = {
    head: null, body: null, documentElement: null,
    createElement(tag) { return new FakeElement(tag, doc) },
    createTextNode(t) { return new FakeTextNode(t) },
    getElementById(id) { return doc.documentElement.querySelector(`#${id}`) },
    querySelector(sel) { return doc.documentElement.querySelector(sel) },
    querySelectorAll(sel) { return doc.documentElement.querySelectorAll(sel) },
    addEventListener(type, fn, cap) { listeners.doc.push({ type, fn, cap }) },
    removeEventListener(type, fn, cap) {
      const i = listeners.doc.findIndex(x => x.type === type && x.fn === fn && x.cap === cap)
      if (i >= 0) listeners.doc.splice(i, 1)
    },
    dispatchEvent() {},
    execCommand() { return true },
  }
  doc.documentElement = new FakeElement('html', doc)
  doc.head = doc.documentElement.appendChild(new FakeElement('head', doc))
  doc.body = doc.documentElement.appendChild(new FakeElement('body', doc))

  const view = doc.body.appendChild(new FakeElement('div', doc))
  view.setAttribute('data-testid', 'conversation-view')
  const thread = view.appendChild(new FakeElement('div', doc))
  thread.className = 'relative flex flex-col gap-y-3'

  const composer = doc.body.appendChild(new FakeElement('div', doc))
  composer.setAttribute('data-testid', 'agent-input-box')
  const editor = composer.appendChild(new FakeElement('div', doc))
  editor.setAttribute('contenteditable', 'true')
  editor.setAttribute('data-lexical-editor', 'true')
  const trigger = composer.appendChild(new FakeElement('button', doc))
  trigger.setAttribute('data-testid', 'model-selector-trigger')
  trigger.setAttribute('aria-label', 'Select model, current: Gemini 4 Neon')
  trigger.setAttribute('title', 'Gemini 4 Neon')
  const nativeSpan = trigger.appendChild(new FakeElement('span', doc))
  nativeSpan.textContent = 'Gemini 4 Neon'

  const panel = doc.body.appendChild(new FakeElement('div', doc))
  panel.setAttribute('data-testid', 'model-selector-panel')

  const allBridgeCalls = []
  const bridgeCalls = []
  const bgBridgeTypes = new Set(['loadHistory', 'saveHistory', 'saveUiState', 'setWorkspace'])
  const timers = []
  const location = { pathname: initialPath }
  let fakeSteps = []
  let projected
  const pair = {
    trueState: {
      getState: () => ({ agentState: { conversationId: location.pathname.split('/').at(-1), fullyIdle: true,
        trajectorySlice: { stepsSlice: { startIndex: 0 }, stepsInSlice: fakeSteps, totalStepsLength: fakeSteps.length } } }),
      onDidChange: () => ({ dispose() {} }),
    },
    optimisticState: { getState: () => projected, setState: value => { projected = value } },
  }
  const sandbox = {
    __agyPowertools: metrics || activity ? {metrics, activity} : undefined,
    __agyNativeBindings: {
      Wb: (_, value) => value,
      I: { CascadeConfigSchema: {}, CascadePlannerConfigSchema: {}, PromptSectionCustomizationConfigSchema: {},
        CortexStepType: { USER_INPUT: 14, PLANNER_RESPONSE: 15, MCP_TOOL: 38 }, CortexStepStatus: { DONE: 3, GENERATING: 8, RUNNING: 2, ERROR: 7, CANCELED: 6 },
        CortexStepMetadataSchema: {}, CortexStepUserInputSchema: {}, CortexStepPlannerResponseSchema: {}, CortexStepMcpToolSchema: {} },
    },
    window: null,
    document: doc,
    location,
    URLSearchParams,
    localStorage,
    CSS: { escape: s => String(s) },
    MutationObserver: class { constructor(cb) { this.cb = cb } observe() {} disconnect() {} },
    KeyboardEvent: class { constructor(t, o) { this.type = t; Object.assign(this, o) } },
    InputEvent: class { constructor(t, o) { this.type = t; Object.assign(this, o) } },
    getComputedStyle: () => ({ overflowY: 'auto' }),
    navigator: { language: browserLocale, clipboard: { writeText: () => Promise.resolve() } },
    crypto: { randomUUID: () => 'uuid-test-1' },
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); timers.push(t); return t },
    clearTimeout,
    setInterval: (fn, ms) => { if (ms === 1200) sandbox.runHealthTick = fn; const t = setInterval(fn, ms); timers.push(t); return t },
    clearInterval,
    __agySupplierBridge: payload => {
      const parsed = JSON.parse(payload)
      allBridgeCalls.push(parsed)
      if (!bgBridgeTypes.has(parsed?.type)) bridgeCalls.push(parsed)
    },
    console,
  }
  // Attach fake React fiber so nativeDialogMessages reads structured trajectory steps
  composer.__reactFiber$test = {
    memoizedState: { memoizedState: pair },
    tag: 10,
    memoizedProps: {
      value: {
        startCascade: async () => {},
        sendUserCascadeMessage: async () => {},
        getCascadeTrajectory: async () => ({ trajectory: { steps: fakeSteps } }),
        navigate: async () => {},
        buildRouteTree: () => {},
      },
    },
    return: null,
  }
  sandbox.window = {
    addEventListener(type, fn, cap) { listeners.win.push({ type, fn, cap }) },
    removeEventListener(type, fn, cap) {
      const i = listeners.win.findIndex(x => x.type === type && x.fn === fn && x.cap === cap)
      if (i >= 0) listeners.win.splice(i, 1)
    },
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(renderSupplierRuntime(preferredLocale), sandbox)
  sandbox.__agySupplier.setCatalog([{
    id: 'p1', name: 'workbuddy', protocol: 'openai',
    models: [{ ref: 'p1::glm-5.3', label: 'workbuddy / glm-5.3', provider: 'workbuddy', model: 'glm-5.3' }],
  }])

  const clickEl = el => listeners.win.find(l => l.type === 'click').fn({
    target: el, preventDefault() {}, stopImmediatePropagation() {},
  })
  const sendText = async txt => {
    editor.textContent = txt
    listeners.doc.find(l => l.type === 'keydown').fn({
      key: 'Enter', shiftKey: false, isComposing: false, target: editor,
      preventDefault() {}, stopImmediatePropagation() {},
    })
    await new Promise(resolve => setTimeout(resolve, 20))
  }

  return {
    sandbox, doc, trigger, panel, composer, editor, thread, view, location, localStorage, listeners, bridgeCalls, allBridgeCalls,
    pair,
    projected: () => projected?.agentState.trajectorySlice.stepsInSlice || [],
    setFakeSteps: steps => { fakeSteps = steps },
    clickEl,
    sendText,
    cleanup() { sandbox.__agySupplier?.dispose?.(); for (const t of timers) { clearInterval(t); clearTimeout(t) } },
  }
}

function pickFirstSupplierModel(env) {
  const prov = env.panel.querySelector('[data-agy-supplier-provider]')
  assert.ok(prov, 'provider row should exist in main menu')
  env.clickEl(prov)
  const item = env.doc.querySelector('[data-agy-supplier-portal] [data-agy-supplier-item]')
  assert.ok(item, 'model item should render inside secondary submenu portal')
  env.clickEl(item)
}

describe('runtime.js DOM, routing, streaming, context, and UX fixes', () => {
  it('uses the saved locale or browser language in the same picker without changing selection', () => {
    for (const [options, title] of [
      [{ preferredLocale: 'zh-CN', browserLocale: 'vi-VN' }, '外接模型：workbuddy / glm-5.3 · 思考深度：默认'],
      [{ browserLocale: 'en-US' }, 'Supplier model: workbuddy / glm-5.3 · Thinking: Default'],
      [{ browserLocale: 'vi-VN' }, 'Mô hình nhà cung cấp: workbuddy / glm-5.3 · Mức suy luận: Mặc định'],
    ]) {
      const env = createHarness(options)
      try {
        pickFirstSupplierModel(env)
        assert.equal(env.trigger.title, title)
      } finally { env.cleanup() }
    }
  })

  it('keeps dropdown copy compact with hover tooltips on tool buttons and effort row', () => {
    const env = createHarness({ preferredLocale: 'zh-CN' })
    try {
      const toolBtns = env.panel.querySelectorAll('[data-agy-supplier-chat-tools]')
      assert.deepEqual(toolBtns.map(b => b.textContent), ['仅聊天', '联网只读', '联网读写'])
      assert.ok(toolBtns.every(b => typeof b.title === 'string' && b.title.length > 0))
      assert.equal(env.panel.querySelector('[data-agy-supplier-item]'), null)
      env.clickEl(env.panel.querySelector('[data-agy-supplier-provider]'))
      const effortRow = env.doc.querySelector('[data-agy-supplier-portal] [data-agy-supplier-effort-row]')
      assert.ok(effortRow)
      assert.match(effortRow.title, /不支持调节/)
      assert.equal(env.panel.querySelector('[data-agy-supplier-effort-note]'), null)
    } finally { env.cleanup() }
  })

  it('preserves native trigger and restores original attributes on dispose() and native model switch', async () => {
    const env = createHarness()
    pickFirstSupplierModel(env)
    assert.equal(env.trigger.getAttribute('data-agy-supplier-active'), 'true')
    assert.match(env.trigger.title, /外接模型/)

    // Switch back to native model via effort option
    const nativeOpt = env.panel.appendChild(env.doc.createElement('button'))
    nativeOpt.setAttribute('data-testid', 'model-selector-effort-option')
    env.clickEl(nativeOpt)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(env.sandbox.__agySupplier.state().selected, null)
    assert.equal(env.trigger.title, 'Gemini 4 Neon')
    assert.equal(env.trigger.getAttribute('aria-label'), 'Select model, current: Gemini 4 Neon')

    // Re-select and dispose
    pickFirstSupplierModel(env)
    env.sandbox.__agySupplier.dispose()
    const trig = env.doc.querySelector('[data-testid="model-selector-trigger"]')
    assert.ok(trig)
    assert.equal(trig.getAttribute('data-agy-supplier-active'), null)
    assert.equal(trig.title, 'Gemini 4 Neon')
    assert.equal(env.doc.getElementById('agy-supplier-style'), null)
    env.cleanup()
  })

  it('ignores unrelated [role="menuitemradio"] when panel is closed, but clears selection on nested submenu portal when panel is open', async () => {
    const env = createHarness()
    pickFirstSupplierModel(env)
    assert.ok(env.sandbox.__agySupplier.state().selected)

    // Close panel -> unrelated menuitemradio must NOT clear supplier selection
    env.panel.remove()
    const outsideRadio = env.doc.body.appendChild(env.doc.createElement('div'))
    outsideRadio.setAttribute('role', 'menuitemradio')
    env.clickEl(outsideRadio)
    assert.equal(env.sandbox.__agySupplier.state().selected?.ref, 'p1::glm-5.3')

    // Re-open panel -> nested Radix submenu portal [role="menuitemradio"] outside panel MUST clear selection
    env.doc.body.appendChild(env.panel)
    const portalRadio = env.doc.body.appendChild(env.doc.createElement('div'))
    portalRadio.setAttribute('role', 'menuitemradio')
    env.clickEl(portalRadio)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(env.sandbox.__agySupplier.state().selected, null)
    env.cleanup()
  })

  it('supports single-open reasoning pre-selection before selecting supplier model', () => {
    const env = createHarness()
    env.clickEl(env.panel.querySelector('[data-agy-supplier-provider]'))
    const highBtn = env.doc.querySelector('[data-agy-supplier-portal] [data-agy-supplier-effort="high"]')
    assert.ok(highBtn)
    env.clickEl(highBtn)
    assert.equal(env.sandbox.__agySupplier.state().pendingReasoning, 'high')
    env.clickEl(env.doc.querySelector('[data-agy-supplier-portal] [data-agy-supplier-item]'))
    assert.equal(env.sandbox.__agySupplier.state().selected?.ref, 'p1::glm-5.3')
    assert.equal(env.sandbox.__agySupplier.state().reasoning, 'high')
    assert.equal(env.localStorage.getItem('agySupplierReasoning:p1::glm-5.3'), 'high')
    env.cleanup()
  })

  it('isolates selection across SPA route changes and cleans stale zombie pending turns on load', async () => {
    const env = createHarness({
      seedLocalStorage: {
        'agySupplierHistory:convA': JSON.stringify([{ id: 'z1', prompt: 'old', answer: '', pending: true }]),
      },
    })
    const histA = JSON.parse(env.localStorage.getItem('agySupplierHistory:convA'))
    assert.equal(histA[0].pending, false)
    assert.match(histA[0].error, /连接已中断/)

    pickFirstSupplierModel(env)
    assert.equal(env.sandbox.__agySupplier.state().selected?.ref, 'p1::glm-5.3')

    env.location.pathname = '/c/convB'
    env.listeners.win.find(l => l.type === 'popstate').fn()
    assert.equal(env.sandbox.__agySupplier.state().selected, null)

    env.location.pathname = '/c/convA'
    env.listeners.win.find(l => l.type === 'popstate').fn()
    assert.equal(env.sandbox.__agySupplier.state().selected?.ref, 'p1::glm-5.3')
    env.cleanup()
  })

  it('routes delta/complete to originating conversationId even after switching routes mid-stream', async () => {
    const env = createHarness()
    pickFirstSupplierModel(env)
    await env.sendText('hello convA')
    const reqId = env.bridgeCalls[0].requestId

    // Switch to convB while streaming
    env.location.pathname = '/c/convB'
    env.listeners.win.find(l => l.type === 'popstate').fn()

    assert.equal(env.sandbox.__agySupplierHost.delta(reqId, 'Answer in A', 'convA'), true)
    assert.equal(env.sandbox.__agySupplierHost.complete(reqId, 'Answer in A', 'convA', 'Think in A'), true)

    const histA = JSON.parse(env.localStorage.getItem('agySupplierHistory:convA'))
    assert.equal(histA[0].pending, false)
    assert.equal(histA[0].answer, 'Answer in A')
    assert.equal(histA[0].trace, 'Think in A')
    env.cleanup()
  })

  it('batches deltas and ignores a stale paint after completion', async () => {
    const env = createHarness()
    try {
      const frames = []
      env.sandbox.requestAnimationFrame = fn => frames.push(fn)
      pickFirstSupplierModel(env)
      await env.sendText('stream batching')
      const id = env.bridgeCalls[0].requestId
      const host = env.sandbox.__agySupplierHost
      const reply = () => env.projected().at(-1).step.value.response
      for (let i = 0; i < 100; i++) host.delta(id, 'x')
      assert.equal(frames.length, 1)
      frames.shift()()
      assert.equal(reply(), 'x'.repeat(100))
      host.delta(id, '\n**ok**')
      frames.shift()()
      assert.equal(reply(), 'x'.repeat(100) + '\n**ok**')
      host.delta(id, ' end')
      host.complete(id, 'x'.repeat(100) + '\n**ok** end', 'convA')
      frames.shift()()
      assert.match(reply(), /\*\*ok\*\* end$/)
    } finally { env.cleanup() }
  })

  it('keeps unpainted text on stop and ignores stale frames after navigation', async () => {
    const env = createHarness()
    try {
      const frames = []
      env.sandbox.requestAnimationFrame = fn => frames.push(fn)
      pickFirstSupplierModel(env)
      await env.sendText('stream stop')
      const id = env.bridgeCalls[0].requestId
      const host = env.sandbox.__agySupplierHost
      host.delta(id, 'saved')
      env.location.pathname = '/c/convB'
      env.listeners.win.find(l => l.type === 'popstate').fn()
      frames.shift()()
      assert.equal(env.doc.querySelector('.agy-supplier-stream'), null)
      host.delta(id, ' tail', 'convA')
      host.stopped(id, 'convA')
      assert.equal(JSON.parse(env.localStorage.getItem('agySupplierHistory:convA'))[0].answer, 'saved tail')
    } finally { env.cleanup() }
  })

  it('throttles writes and excludes private reasoning from projected steps', async () => {
    const env = createHarness()
    pickFirstSupplierModel(env)
    await env.sendText('stream perf')
    const reqId = env.bridgeCalls[0].requestId

    env.localStorage.resetSetItemCount()
    for (let i = 0; i < 20; i++) env.sandbox.__agySupplierHost.reasoning(reqId, 'r')
    assert.equal(env.projected().at(-1).step.value.response, '…')
    for (let i = 0; i < 40; i++) env.sandbox.__agySupplierHost.delta(reqId, 'x')
    // Throttled: far fewer than 60 synchronous writes
    assert.ok(env.localStorage.getSetItemCount() <= 4, `Expected throttled writes <= 4, got ${env.localStorage.getSetItemCount()}`)

    env.sandbox.__agySupplierHost.complete(reqId, 'x'.repeat(40), 'convA', 'r'.repeat(20))
    assert.doesNotMatch(JSON.stringify(env.projected().map(x => x.step)), /rrrr/)
    env.cleanup()
  })

  it('delegates Markdown intact to the native renderer without mounting custom DOM', async () => {
    const env = createHarness()
    pickFirstSupplierModel(env)
    await env.sendText('markdown')
    const text = '##### H5\r\n```js\r\n**code**\r\n```\r\n|a|b|\r\n|---|---|'
    env.sandbox.__agySupplierHost.complete(env.bridgeCalls[0].requestId, text, 'convA')
    assert.equal(env.projected().at(-1).step.value.response, text)
    assert.equal(env.doc.querySelector('.agy-supplier-body'), null)
    env.cleanup()
  })

  it('interleaves native and supplier context chronologically and enforces alternating user-first roles', async () => {
    const env = createHarness({
      seedLocalStorage: {
        'agySupplierHistory:convA': JSON.stringify([
          { id: 't1', prompt: 'sup Q1', answer: 'sup A1', nativeCountAtSend: 2, pending: false },
          { id: 't2', prompt: 'stopped Q', answer: '', stopped: true, nativeCountAtSend: 2, pending: false },
        ]),
      },
    })
    env.setFakeSteps([
      { step: { case: 'userInput', value: { userResponse: 'nat Q1' } } },
      { step: { case: 'plannerResponse', value: { response: 'nat A1' } } },
      { step: { case: 'userInput', value: { userResponse: 'nat Q2' } } },
      { step: { case: 'plannerResponse', value: { response: 'nat A2' } } },
    ])
    pickFirstSupplierModel(env)
    await env.sendText('final Q')
    const sent = env.bridgeCalls[0].messages
    assert.deepEqual(sent.map(m => [m.role, m.content]), [
      ['user', 'nat Q1'],
      ['assistant', 'nat A1'],
      ['user', 'sup Q1'],
      ['assistant', 'sup A1'],
      ['user', 'nat Q2'],
      ['assistant', 'nat A2'],
      ['user', 'final Q'],
    ])
    env.cleanup()
  })

  it('rejects late deltas and forwards stop through the composer', async () => {
    const env = createHarness()
    pickFirstSupplierModel(env)
    await env.sendText('first try')
    const req1 = env.bridgeCalls[0].requestId
    env.sandbox.__agySupplierHost.complete(req1, 'done1', 'convA')

    assert.equal(env.sandbox.__agySupplierHost.delta(req1, 'late', 'convA'), false)
    // Stop button disables and switches label + attachment warning + status close button
    const att = env.composer.appendChild(env.doc.createElement('img'))
    att.setAttribute('src', 'x.png')
    await env.sendText('with attachment')
    const statusBox = env.doc.querySelector('[data-agy-supplier-status]')
    assert.ok(statusBox)
    assert.match(statusBox.textContent, /不支持转发图片或文件附件/)
    env.clickEl(statusBox.querySelector('[data-agy-supplier-close-status]'))
    assert.equal(env.doc.querySelector('[data-agy-supplier-status]'), null)

    const stopBtn = env.doc.querySelector('[data-agy-supplier-composer-stop]')
    assert.ok(stopBtn)
    env.clickEl(stopBtn)
    assert.equal(stopBtn.disabled, true)
    assert.equal(env.bridgeCalls.at(-1).type, 'abort')
    env.cleanup()
  })

  it('renders and toggles the 2 hybrid mix switches inside model selector, syncing bridge & trigger badge', () => {
    const env = createHarness()
    const blindToggle = env.panel.querySelector('[data-agy-supplier-mix-toggle="blindReviewMix"]')
    const blindRow = env.panel.querySelector('[data-agy-supplier-mix-row="blindReviewMix"]')
    const swarmToggle = env.panel.querySelector('[data-agy-supplier-mix-toggle="swarmMix"]')
    assert.ok(blindToggle)
    assert.ok(blindRow)
    assert.ok(swarmToggle)
    assert.equal(blindToggle.querySelector('.agy-sup-mix-title'), null)
    assert.equal(blindToggle.getAttribute('aria-checked'), 'false')
    assert.equal(env.trigger.getAttribute('data-agy-supplier-mix-on'), null)

    env.clickEl(env.panel.querySelector('[data-agy-supplier-provider]'))
    const item = env.doc.querySelector('[data-agy-supplier-portal] [data-agy-supplier-item]')
    assert.ok(item)
    assert.equal(item.querySelector('.kind'), null)
    assert.equal(item.children[0].className, 'model')
    assert.equal(item.children.at(-1).className, 'tick')

    env.clickEl(blindToggle)
    assert.equal(env.panel.querySelector('[data-agy-supplier-mix-toggle="blindReviewMix"]').getAttribute('aria-checked'), 'true')
    assert.equal(env.trigger.getAttribute('data-agy-supplier-mix-on'), 'true')
    assert.deepEqual(env.bridgeCalls.at(-1), { type: 'setMixConfig', blindReviewMix: true, swarmMix: false, chatToolsMode: 'web_readonly' })
    assert.deepEqual(JSON.parse(env.localStorage.getItem('agySupplierMixConfig')), { blindReviewMix: true, swarmMix: false, chatToolsMode: 'web_readonly' })

    env.clickEl(env.panel.querySelector('[data-agy-supplier-mix-row="blindReviewMix"]'))
    assert.equal(env.panel.querySelector('[data-agy-supplier-mix-toggle="blindReviewMix"]').getAttribute('aria-checked'), 'false')
    env.clickEl(env.panel.querySelector('[data-agy-supplier-mix-row="blindReviewMix"]'))
    assert.equal(env.panel.querySelector('[data-agy-supplier-mix-toggle="blindReviewMix"]').getAttribute('aria-checked'), 'true')

    const fullBtn = env.panel.querySelector('[data-agy-supplier-chat-tools="full"]')
    assert.ok(fullBtn)
    env.clickEl(fullBtn)
    assert.equal(env.sandbox.__agySupplier.state().mixConfig.chatToolsMode, 'full')
    assert.equal(env.bridgeCalls.at(-1).chatToolsMode, 'full')

    env.clickEl(env.panel.querySelector('[data-agy-supplier-mix-toggle="swarmMix"]'))
    assert.equal(env.sandbox.__agySupplier.state().mixConfig.swarmMix, true)

    env.sandbox.__agySupplier.setMixConfig({ blindReviewMix: false, swarmMix: false })
    assert.equal(env.trigger.getAttribute('data-agy-supplier-mix-on'), null)

    env.sandbox.__agySupplier.setMixConfig({ blindReviewMix: true, swarmMix: false })
    assert.equal(env.trigger.getAttribute('data-agy-supplier-mix-on'), 'true')
    env.sandbox.__agySupplier.dispose()
    assert.equal(env.trigger.getAttribute('data-agy-supplier-mix-on'), null)
    env.cleanup()
  })

  it('uses the same activity UI for different catalog protocols and final-only snapshots', async () => {
    for (const protocol of ['openai', 'openai-responses', 'anthropic', 'gemini']) {
      const env = createHarness({ preferredLocale: 'en-US' })
      const provider = `fixture-${protocol}`
      env.sandbox.__agySupplier.setCatalog([{ id: provider, name: provider, protocol,
        models: [{ ref: `${provider}::demo`, label: provider, provider, model: 'demo' }] }])
      pickFirstSupplierModel(env)
      await env.sendText('inspect')
      const id = env.bridgeCalls.at(-1).requestId
      const host = env.sandbox.__agySupplierHost
      host.delta(id, 'plan', 'convA')
      host.toolEvent(id, { id: 't', name: 'read_file', round: 1, status: 'running' }, 'convA')
      host.toolEvent(id, { id: 't', name: 'read_file', round: 1, status: 'ok' }, 'convA')
      host.complete(id, 'done', 'convA')
      assert.deepEqual(Array.from(env.projected(), x => x.step.value.response || x.step.value.toolCall?.name || x.step.value.userResponse), ['inspect', 'plan', 'read_file', 'done'])
      env.cleanup()
    }
  })

  it('replays interleaved rounds without repeating notes in the final answer', async () => {
    const env = createHarness()
    pickFirstSupplierModel(env)
    await env.sendText('two rounds')
    const id = env.bridgeCalls[0].requestId
    const host = env.sandbox.__agySupplierHost
    const emit = (round, key, status) => host.toolEvent(id, { id: key, round, name: 'read_file', args: { path: '/tmp/' + key + '.txt' }, status }, 'convA')
    host.reasoning(id, 'summary one', 'convA')
    host.delta(id, 'note one', 'convA')
    emit(1, 'a', 'running')
    assert.equal(env.projected().at(-2).step.value.result.value, 'running')
    const first = env.projected()[0]
    const running = env.projected().at(-2)
    assert.equal(running.status, 2)
    assert.equal(env.projected().at(-1).status, 8)
    emit(1, 'b', 'running')
    assert.equal(env.projected()[0], first)
    assert.equal(env.projected().at(-3), running)
    assert.equal(env.pair.optimisticState.getState().agentState.trajectorySlice.totalStepsLength, env.projected().length)
    assert.equal(env.pair.trueState.getState().agentState.trajectorySlice.totalStepsLength, 0)
    emit(1, 'b', 'ok')
    emit(1, 'a', 'ok')
    host.reasoning(id, 'summary two', 'convA')
    host.delta(id, 'note two', 'convA')
    emit(2, 'c', 'running')
    emit(2, 'c', 'error')
    host.complete(id, 'note onenote twofinal', 'convA', 'summary onesummary two')
    const saved = compactTurns(JSON.parse(env.localStorage.getItem('agySupplierHistory:convA')))
    assert.deepEqual(saved.at(-1).steps.map(s => s.end), [2, 3])
    const replay = createHarness({ seedLocalStorage: { 'agySupplierHistory:convA': JSON.stringify(saved) } })
    for (const view of [env, replay]) {
      assert.deepEqual(Array.from(view.projected(), x => x.step.value.response || x.step.value.toolCall?.id || x.step.value.userResponse),
        ['two rounds', 'note one', 'a', 'b', 'note two', 'c', 'final'])
      view.cleanup()
    }
  })

  it('keeps stopped tool activity visible without inventing a reasoning summary', async () => {
    const env = createHarness()
    pickFirstSupplierModel(env)
    await env.sendText('stop')
    const id = env.bridgeCalls[0].requestId
    const host = env.sandbox.__agySupplierHost
    host.toolEvent(id, { id: 'r', round: 1, name: 'read_file', status: 'running' }, 'convA')
    host.stopped(id, 'convA')
    assert.equal(env.projected().at(-2).step.value.result.value, 'stopped')
    assert.match(env.projected().at(-1).step.value.response, /已停止/)
    env.cleanup()
  })

  it('renders live toolEvent progress and collapsible tool trace in chat turns', async () => {
    const env = createHarness()
    pickFirstSupplierModel(env)
    await env.sendText('search online')
    const reqId = env.bridgeCalls[0].requestId

    assert.equal(env.sandbox.__agySupplierHost.toolEvent(reqId, { id: 't1', name: 'web_search', args: { query: 'Node 24' }, status: 'running' }, 'convA'), true)
    assert.equal(env.projected().at(-2).step.value.result.value, 'running')
    env.sandbox.__agySupplierHost.toolEvent(reqId, { id: 't1', name: 'web_search', status: 'ok', summary: 'found' }, 'convA')
    assert.equal(env.projected().at(-2).step.value.result.value, 'ok: found')
    assert.equal(env.projected().length, 3)
    env.cleanup()
  })

  it('fails closed without a native adapter and preserves unsent text', async () => {
    const env = createHarness()
    delete env.sandbox.__agyNativeBindings
    pickFirstSupplierModel(env)
    await env.sendText('keep draft')
    assert.equal(env.bridgeCalls.length, 0)
    assert.equal(env.editor.textContent, 'keep draft')
    assert.ok(env.doc.querySelector('[data-agy-supplier-status][data-error]'))
    env.cleanup()
  })

  it('preserves trigger textContent, marks injected roots with data-agy-ext-root/translate=no, and guards Enter/Escape', async () => {
    const env = createHarness()
    pickFirstSupplierModel(env)

    // 1. Trigger textContent must not concatenate supplier label with native model name
    const labelEl = env.trigger.querySelector('.agy-supplier-selected-label')
    assert.ok(labelEl)
    assert.equal(labelEl.getAttribute('data-agy-ext-root'), 'true')
    assert.equal(labelEl.getAttribute('translate'), 'no')
    const agyLabel = labelEl.querySelector('span').getAttribute('data-agy-label')
    assert.ok(agyLabel && agyLabel.length > 0)
    assert.equal(env.trigger.textContent.includes(agyLabel), false)

    // 2. Menu root carries data-agy-ext-root and translate="no"
    const menu = env.doc.querySelector('[data-agy-supplier-menu]')
    assert.equal(menu.getAttribute('data-agy-ext-root'), 'true')
    assert.equal(menu.getAttribute('translate'), 'no')

    // 3. closeMenu() must NOT dispatch global Escape on document
    let docEscapeCount = 0
    env.doc.addEventListener('keydown', e => { if (e.key === 'Escape') docEscapeCount += 1 })
    env.trigger.setAttribute('aria-expanded', 'false')
    pickFirstSupplierModel(env)
    assert.equal(docEscapeCount, 0)

    // 4. Enter is NOT intercepted when [role="listbox"] is open, or sendWithModEnter without Ctrl/Meta
    const keydown = env.listeners.doc.find(l => l.type === 'keydown').fn
    const listbox = env.doc.body.appendChild(env.doc.createElement('div'))
    listbox.setAttribute('role', 'listbox')
    env.editor.textContent = 'hello'
    let prevented = false
    keydown({
      key: 'Enter', shiftKey: false, altKey: false, isComposing: false, target: env.editor,
      preventDefault: () => { prevented = true }, stopImmediatePropagation: () => {},
    })
    assert.equal(prevented, false, 'must not intercept Enter when [role="listbox"] is open')
    listbox.remove()

    env.localStorage.setItem('sendWithModEnter', 'true')
    keydown({
      key: 'Enter', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, isComposing: false, target: env.editor,
      preventDefault: () => { prevented = true }, stopImmediatePropagation: () => {},
    })
    assert.equal(prevented, false, 'must not intercept plain Enter when sendWithModEnter is enabled')

    keydown({
      key: 'Enter', shiftKey: false, altKey: false, ctrlKey: true, metaKey: false, isComposing: false, target: env.editor,
      preventDefault: () => { prevented = true }, stopImmediatePropagation: () => {},
    })
    assert.equal(prevented, true, 'Ctrl+Enter should submit when sendWithModEnter is enabled')

    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(env.doc.querySelector('[data-agy-supplier-turn]'), null)
    assert.equal(env.projected()[0].step.value.userResponse, 'hello')

    env.cleanup()
  })

  it('ignores hidden zero-rect empty listbox on Enter and clears Lexical state via update() when parseEditorState is absent', async () => {
    const env = createHarness({ initialPath: '/c/conv-listbox-lex' })
    const emptyListbox = env.doc.body.appendChild(env.doc.createElement('div'))
    emptyListbox.setAttribute('role', 'listbox')
    emptyListbox.getClientRects = () => [{ width: 0, height: 0 }]
    emptyListbox.getBoundingClientRect = () => ({ width: 0, height: 0 })

    let rootCleared = false
    let discreteOpt = false
    const rootNode = {
      clear() {
        rootCleared = true
        env.editor.textContent = ''
      },
      select() {},
    }
    env.editor.__lexicalEditor = {
      _pendingEditorState: { _nodeMap: new Map([['root', rootNode]]) },
      getEditorState() { return this._pendingEditorState },
      update(fn, opts) {
        discreteOpt = Boolean(opts?.discrete)
        fn()
      },
    }

    env.trigger.setAttribute('aria-expanded', 'false')
    pickFirstSupplierModel(env)
    assert.equal(env.sandbox.__agySupplier.state().selected?.ref, 'p1::glm-5.3')

    env.editor.textContent = 'enter test prompt'
    let prevented = false
    let stopped = false
    const keydown = env.listeners.doc.find(l => l.type === 'keydown').fn
    keydown({
      key: 'Enter',
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      isComposing: false,
      target: env.editor,
      preventDefault() { prevented = true },
      stopImmediatePropagation() { stopped = true },
    })
    await new Promise(resolve => setTimeout(resolve, 60))

    assert.equal(prevented, true)
    assert.equal(stopped, true)
    assert.equal(env.bridgeCalls.length, 1)
    assert.equal(env.bridgeCalls[0].messages.at(-1).content, 'enter test prompt')
    assert.equal(rootCleared, true)
    assert.equal(discreteOpt, true)
    assert.equal(env.editor.textContent, '')

    env.cleanup()
  })


  it('preserves landing selection across conversation creation and clears Lexical state', async () => {
    const env = createHarness({ initialPath: '/' })
    env.view.remove() // Simulate landing page without [data-testid="conversation-view"]
    const origFiber = env.composer.__reactFiber$test
    let nativeSentCount = 0
    let lexicalStateSet = null
    env.composer.__reactFiber$test = {
      memoizedState: { memoizedState: env.pair },
      tag: 10,
      memoizedProps: {
        value: {
          ...origFiber.memoizedProps.value,
          startCascade: async () => {},
          sendUserCascadeMessage: async () => { nativeSentCount += 1 },
          navigate: async ({ to }) => {
            env.location.pathname = to
            env.doc.body.appendChild(env.view)
          },
          buildRouteTree: () => {},
        },
      },
      return: null,
    }
    env.editor.__lexicalEditor = {
      parseEditorState: json => ({ parsed: json }),
      setEditorState: st => { lexicalStateSet = st },
    }

    pickFirstSupplierModel(env)
    assert.equal(env.sandbox.__agySupplier.state().selected?.ref, 'p1::glm-5.3')

    const sendBtn = env.composer.appendChild(env.doc.createElement('button'))
    sendBtn.setAttribute('aria-label', 'Send message')
    env.editor.textContent = 'hello from landing'
    env.clickEl(sendBtn)
    await new Promise(resolve => setTimeout(resolve, 400))

    assert.equal(env.location.pathname, '/c/uuid-test-1')
    assert.equal(env.sandbox.__agySupplier.state().selected?.ref, 'p1::glm-5.3')
    assert.equal(env.localStorage.getItem('agySupplierSelection:uuid-test-1'), 'p1::glm-5.3')
    assert.equal(env.bridgeCalls.length, 1)
    assert.equal(env.bridgeCalls[0].messages.at(-1).content, 'hello from landing')
    assert.ok(lexicalStateSet?.parsed?.includes('"paragraph"'))
    assert.equal(nativeSentCount, 0)

    env.cleanup()
  })


  for (const kind of ['project', 'environment', 'standalone', 'pseudoProject', 'magicWorkspace']) {
    it('starts a normal landing conversation for ' + kind, async () => {
      const env = createHarness({ initialPath: '/' })
      env.doc.querySelector('[data-testid="conversation-view"]')?.remove()

      const startedArgs = []
      const navArgs = []
      const storeState = {
        newConvoResourceSelector: {
          isMagicWorkspaceSelected: false,
          lastSelectedProjectId: 'proj-rt',
          lastLocalSelection: { kind: kind === 'environment' ? 'project' : kind, id: 'proj-rt' },
          selectedEnvironmentByProject: kind === 'environment' ? { 'proj-rt': { type: 'environment', id: 'env1' } } : {},
        },
        sidebarProjects: {
          projects: [{ id: 'proj-rt', name: 'Routertest', folderUris: kind === 'environment' ? [] : ['file:///c%3A/Routertest'] }],
        },
        trajectorySummaries: { summaries: {} },
        newConvoWorkspace: { workspaceUrisByCascadeId: {} },
      }
      const rootChild = env.composer
      rootChild.__reactFiber$test = {
        memoizedState: { memoizedState: env.pair },
        tag: 10,
        memoizedProps: {
          value: {
            store: { getState: () => storeState },
            startCascade: async args => { startedArgs.push(args) },
            sendUserCascadeMessage: async () => {},
            getCascadeTrajectory: async () => ({ trajectory: { steps: [] } }),
            navigate: async args => {
              navArgs.push(args)
              env.location.pathname = '/c/uuid-test-1'
              const newView = env.doc.createElement('div')
              newView.setAttribute('data-testid', 'conversation-view')
              env.doc.body.appendChild(newView)
            },
            buildRouteTree: () => {},
          },
        },
        return: null,
      }

      env.trigger.setAttribute('aria-expanded', 'false')
      pickFirstSupplierModel(env)

      const sendBtn = env.composer.appendChild(env.doc.createElement('button'))
      sendBtn.setAttribute('aria-label', 'Send message')
      env.editor.textContent = 'check this project'
      env.clickEl(sendBtn)
      await new Promise(resolve => setTimeout(resolve, 400))

      assert.equal(startedArgs.length, 1)
      const bound = kind === 'project' || kind === 'environment'
      assert.equal('workspaceUris' in startedArgs[0], false)
      assert.equal('trajectoryType' in startedArgs[0], false)
      assert.equal(startedArgs[0].projectEnvConfig?.projectId, bound ? 'proj-rt' : undefined)
      if (bound) {
        const target = startedArgs[0].projectEnvConfig.target
        assert.equal(target.case, kind === 'environment' ? 'environmentId' : 'defaultProjectEnvironment')
        if (kind === 'environment') assert.equal(target.value, 'env1')
      }
      assert.equal(navArgs.length, 1)
      assert.equal(navArgs[0].to, '/c/uuid-test-1')
      assert.equal(navArgs[0].search?.({})?.project, bound ? 'proj-rt' : undefined)
      assert.equal(env.bridgeCalls.length, 1)
      if (kind === 'project') assert.equal(env.bridgeCalls[0].cwd, 'file:///c:/Routertest')
      assert.equal(env.bridgeCalls[0].messages.at(-1).content, 'check this project')

      env.cleanup()
    })
  }

  it('survives MutationObserver route race on landing send, keeps Turn 2 intercepted, and remembers sticky selection on new chat', async () => {
    const env = createHarness({ initialPath: '/' })
    env.view.remove()
    let observerCb = null
    env.sandbox.__agySupplier.dispose()
    env.sandbox.MutationObserver = class { constructor(cb) { observerCb = cb } observe() {} disconnect() {} }
    vm.runInContext(renderSupplierRuntime(), env.sandbox)
    env.sandbox.__agySupplier.setCatalog([{
      id: 'prov_opus', name: 'opus5.5', protocol: 'openai',
      models: [{ ref: 'prov_opus::opus5.5', label: 'opus5.5 / opus5.5', provider: 'opus5.5', model: 'opus5.5' }],
    }])
    const origFiber = env.composer.__reactFiber$test
    env.composer.__reactFiber$test = {
      memoizedState: { memoizedState: env.pair },
      tag: 10,
      memoizedProps: {
        value: {
          ...origFiber.memoizedProps.value,
          navigate: async ({ to }) => {
            env.location.pathname = to
            env.doc.body.appendChild(env.view)
            observerCb?.() // Simulate React mount triggering MutationObserver mid-navigation
          },
        },
      },
      return: null,
    }

    pickFirstSupplierModel(env)
    // Concise label deduplicates identical provider/model name while preserving chevron
    assert.equal(env.trigger.querySelector('.agy-supplier-selected-label span').getAttribute('data-agy-label'), 'opus5.5')
    assert.ok(env.trigger.querySelector('.agy-supplier-chevron'))

    await env.sendText('turn 1 from landing')
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal(env.location.pathname, '/c/uuid-test-1')
    assert.equal(env.sandbox.__agySupplier.state().selected?.ref, 'prov_opus::opus5.5')
    assert.equal(env.trigger.getAttribute('data-agy-supplier-active'), 'true')

    // Turn 2 must still be intercepted by opus5.5 (not leaked to native Gemini!)
    env.editor.textContent = 'turn 2 follow-up'
    let p2 = false
    env.listeners.doc.find(l => l.type === 'keydown').fn({
      key: 'Enter', shiftKey: false, altKey: false, isComposing: false, target: env.editor,
      preventDefault() { p2 = true }, stopImmediatePropagation() {},
    })
    assert.equal(p2, true)

    // Navigating back to New Chat (/) keeps sticky selection just like native models
    env.view.remove()
    env.location.pathname = '/'
    env.listeners.win.find(l => l.type === 'popstate').fn()
    assert.equal(env.sandbox.__agySupplier.state().selected?.ref, 'prov_opus::opus5.5')

    // Explicitly choosing a native model clears sticky selection
    const nativeItem = env.panel.appendChild(env.doc.createElement('button'))
    nativeItem.setAttribute('data-testid', 'model-selector-effort-option')
    env.clickEl(nativeItem)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(env.localStorage.getItem('agySupplierLastSelection'), null)
    env.cleanup()
  })

  it('never silently falls through to native model when landing cannot auto-create and targets active composer among multiples', async () => {
    const env = createHarness({ initialPath: '/' })
    env.view.remove()
    env.composer.__reactFiber$test = null // Simulate unavailable startCascade/router
    pickFirstSupplierModel(env)

    env.editor.textContent = 'must not leak to gemini'
    let prevented = false
    env.listeners.doc.find(l => l.type === 'keydown').fn({
      key: 'Enter', shiftKey: false, altKey: false, isComposing: false, target: env.editor,
      preventDefault() { prevented = true }, stopImmediatePropagation() {},
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(prevented, true, 'Enter must be intercepted rather than leaking to native Gemini')
    assert.ok(env.doc.querySelector('[data-agy-supplier-status][data-error]'))

    // Multi-composer isolation: add an earlier hidden composer in DOM and ensure active composer inside view still intercepts
    const hiddenComposer = env.doc.createElement('div')
    hiddenComposer.setAttribute('data-testid', 'agent-input-box')
    env.doc.body.prepend(hiddenComposer)
    env.doc.body.appendChild(env.view)
    env.view.appendChild(env.composer)
    env.composer.__reactFiber$test = { memoizedState: { memoizedState: env.pair } }
    env.location.pathname = '/c/conv-multi'
    env.listeners.win.find(l => l.type === 'popstate').fn()
    pickFirstSupplierModel(env)
    env.editor.textContent = 'second composer msg'
    let preventedMulti = false
    env.listeners.doc.find(l => l.type === 'keydown').fn({
      key: 'Enter', shiftKey: false, altKey: false, isComposing: false, target: env.editor,
      preventDefault() { preventedMulti = true }, stopImmediatePropagation() {},
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(preventedMulti, true)
    assert.equal(env.bridgeCalls.at(-1)?.messages?.at(-1)?.content, 'second composer msg')
    env.cleanup()
  })

  it('mounts supplier menu inside native scrollable list container so it never overlaps footer (Issues #2/#3)', () => {
    const env = createHarness()
    env.panel.replaceChildren()
    const outer = env.panel.appendChild(env.doc.createElement('div'))
    outer.className = 'flex flex-col flex-grow min-h-0'
    const nativeScroll = outer.appendChild(env.doc.createElement('div'))
    nativeScroll.className = 'overflow-y-auto flex-1'
    const nativeRow = nativeScroll.appendChild(env.doc.createElement('div'))
    nativeRow.setAttribute('role', 'menuitem')
    const footer = env.panel.appendChild(env.doc.createElement('div'))
    footer.textContent = '查看用量 / Google AI Pro'

    env.sandbox.__agySupplier.setCatalog([{
      id: 'p1', name: 'workbuddy', protocol: 'openai',
      models: [{ ref: 'p1::glm-5.3', label: 'workbuddy / glm-5.3', provider: 'workbuddy', model: 'glm-5.3' }],
    }])
    const menu = env.panel.querySelector('[data-agy-supplier-menu]')
    assert.ok(menu)
    assert.equal(menu.parentElement, nativeScroll, 'menu must mount inside native overflow-y-auto scroll container')
    assert.equal(menu.getAttribute('data-agy-supplier-scroll'), 'host')
    assert.equal(footer.parentElement, env.panel)
    env.cleanup()
  })

  it('shows native composer Stop button while streaming, stops on Escape, forwards data:image attachments, and forwards task Markdown', async () => {
    const env = createHarness()
    const sendBtn = env.composer.appendChild(env.doc.createElement('button'))
    sendBtn.setAttribute('data-testid', 'send-button')
    let clearedMedia = null
    const origBoxFiber = env.composer.__reactFiber$test
    env.composer.__reactFiber$test = {
      memoizedState: { memoizedState: env.pair },
      tag: 10,
      memoizedProps: {
        value: {
          ...origBoxFiber.memoizedProps.value,
          inputBoxRef: { current: { setMediaAttachments: list => { clearedMedia = list } } },
        },
      },
      return: null,
    }
    pickFirstSupplierModel(env)

    const png = 'data:image/png;base64,iVBORw0KGgo='
    const imgEl = env.composer.appendChild(env.doc.createElement('img'))
    imgEl.setAttribute('src', png)
    await env.sendText('check screenshot')
    assert.ok(clearedMedia && clearedMedia.length === 0, 'sending image attachment should clear native media attachments')
    assert.equal(env.bridgeCalls.length, 1)
    assert.deepEqual(env.bridgeCalls[0].images, [png])
    const storedHist = JSON.parse(env.localStorage.getItem('agySupplierHistory:convA'))
    assert.equal(storedHist[0].images, undefined, 'raw base64 images must not bloat localStorage')
    assert.equal(storedHist[0].imageCount, 1)
    assert.equal(env.doc.querySelector('[data-agy-supplier-status]'), null, 'valid data:image should not warn unsupported')
    assert.equal(env.composer.getAttribute('data-agy-supplier-generating'), 'true')
    const compStop = env.composer.querySelector('[data-agy-supplier-composer-stop]')
    assert.ok(compStop)

    // Press Escape to stop generation cleanly
    env.panel.remove()
    let escPrevented = false
    env.listeners.doc.find(l => l.type === 'keydown').fn({
      key: 'Escape', defaultPrevented: false, target: env.editor,
      preventDefault() { escPrevented = true }, stopImmediatePropagation() {},
    })
    assert.equal(escPrevented, true)
    assert.equal(env.bridgeCalls.at(-1).type, 'abort')
    const reqId = env.bridgeCalls[0].requestId
    assert.equal(env.sandbox.__agySupplierHost.heartbeat(reqId, 'convA'), true)
    env.sandbox.__agySupplierHost.complete(reqId, '- [x] Done\n- [ ] Todo\n***Both***', 'convA', 'thought')
    assert.equal(env.sandbox.__agySupplierHost.error(reqId, 'late timeout should be ignored', 'convA'), false)
    assert.equal(env.composer.getAttribute('data-agy-supplier-generating'), null)
    assert.equal(env.composer.querySelector('[data-agy-supplier-composer-stop]'), null)
    assert.equal(env.projected().at(-1).step.value.response, '- [x] Done\n- [ ] Todo\n***Both***')
    env.cleanup()
  })

  it('injects an enabled supplier Send button when native Send is disabled (e.g. zero native quota) and shows keepalive heartbeat text', async () => {
    const env = createHarness()
    const nativeSend = env.composer.appendChild(env.doc.createElement('button'))
    nativeSend.setAttribute('data-testid', 'send-button')
    nativeSend.disabled = true
    env.editor.textContent = 'send while native quota is zero'

    pickFirstSupplierModel(env)
    assert.equal(env.composer.getAttribute('data-agy-supplier-override-send'), 'true')
    const supSend = env.composer.querySelector('[data-agy-supplier-send]')
    assert.ok(supSend, 'enabled supplier send button must appear when native send button is disabled')

    env.clickEl(supSend)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(env.bridgeCalls.length, 1)
    assert.equal(env.bridgeCalls[0].messages.at(-1).content, 'send while native quota is zero')
    assert.equal(env.composer.getAttribute('data-agy-supplier-override-send'), null)
    assert.equal(env.composer.querySelector('[data-agy-supplier-send]'), null)

    const reqId = env.bridgeCalls[0].requestId
    env.sandbox.__agySupplierHost.heartbeat(reqId, 'convA', '已连接上游，等待首字（中转站保活中 · 已等待 30s）')
    assert.match(env.projected().at(-1).step.value.response, /中转站保活中 · 已等待 30s/)
    env.cleanup()
  })

  it('replaces the rightmost Voice/Live toolbar button with Stop when Send is unmounted on empty composer (Issue #12) and re-anchors cleanly', async () => {
    const env = createHarness()
    const toolbar = env.composer.appendChild(env.doc.createElement('div'))
    const leftGroup = toolbar.appendChild(env.doc.createElement('div'))
    const plusBtn = leftGroup.appendChild(env.doc.createElement('button'))
    plusBtn.textContent = '+'
    plusBtn.getBoundingClientRect = () => ({ left: 20, right: 48, top: 200, bottom: 228, width: 28, height: 28 })
    leftGroup.appendChild(env.trigger)
    env.trigger.getBoundingClientRect = () => ({ left: 60, right: 260, top: 200, bottom: 228, width: 200, height: 28 })

    const rightGroup = toolbar.appendChild(env.doc.createElement('div'))
    const autoBtn = rightGroup.appendChild(env.doc.createElement('button'))
    autoBtn.textContent = '自动'
    autoBtn.getBoundingClientRect = () => ({ left: 820, right: 880, top: 200, bottom: 228, width: 60, height: 28 })
    const micBtn = rightGroup.appendChild(env.doc.createElement('button'))
    micBtn.setAttribute('aria-label', 'Microphone')
    micBtn.appendChild(env.doc.createElement('svg'))
    micBtn.getBoundingClientRect = () => ({ left: 890, right: 918, top: 200, bottom: 228, width: 28, height: 28 })
    const liveBtn = rightGroup.appendChild(env.doc.createElement('button'))
    liveBtn.appendChild(env.doc.createElement('svg'))
    liveBtn.getBoundingClientRect = () => (
      liveBtn.hasAttribute('data-agy-supplier-hidden-anchor')
        ? { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }
        : { left: 926, right: 958, top: 198, bottom: 230, width: 32, height: 32 }
    )

    pickFirstSupplierModel(env)
    await env.sendText('trigger stop placement test')

    const stopBtn = env.composer.querySelector('[data-agy-supplier-composer-stop]')
    assert.ok(stopBtn, 'stop button should be rendered')
    assert.equal(stopBtn.parentElement, rightGroup, 'stop button must mount inside right toolbar group, NOT bare composer')
    assert.equal(stopBtn.hasAttribute('data-agy-supplier-floating'), false)
    assert.equal(stopBtn.style.width, '32px')
    assert.equal(liveBtn.getAttribute('data-agy-supplier-hidden-anchor'), 'true')
    assert.equal(micBtn.hasAttribute('data-agy-supplier-hidden-anchor'), false, 'must NOT hide mic button')
    assert.equal(autoBtn.hasAttribute('data-agy-supplier-hidden-anchor'), false, 'must NOT hide auto button')

    // Re-running sync while liveBtn is hidden (0x0 rect) must NOT oscillate to micBtn
    env.sandbox.__agySupplier.ping()
    assert.equal(liveBtn.getAttribute('data-agy-supplier-hidden-anchor'), 'true')
    assert.equal(micBtn.hasAttribute('data-agy-supplier-hidden-anchor'), false)
    assert.equal(stopBtn.parentElement, rightGroup)

    // Typing a draft while generating swaps Live -> Send; stopBtn must re-anchor onto Send
    liveBtn.remove()
    const sendBtn = rightGroup.appendChild(env.doc.createElement('button'))
    sendBtn.setAttribute('data-testid', 'send-button')
    sendBtn.getBoundingClientRect = () => ({ left: 926, right: 956, top: 199, bottom: 229, width: 30, height: 30 })
    env.editor.textContent = 'draft while generating'
    env.listeners.doc.find(l => l.type === 'input').fn({ target: env.editor })
    assert.equal(sendBtn.getAttribute('data-agy-supplier-hidden-anchor'), 'true')
    assert.equal(stopBtn.parentElement, rightGroup)

    // Complete -> stop removed and hidden anchor restored
    const reqId = env.bridgeCalls[0].requestId
    env.sandbox.__agySupplierHost.complete(reqId, 'done', 'convA', '')
    assert.equal(env.composer.querySelector('[data-agy-supplier-composer-stop]'), null)
    assert.equal(sendBtn.hasAttribute('data-agy-supplier-hidden-anchor'), false)
    env.cleanup()
  })

  it('prevents Voice/Live overlap when Send is opacity-0 or Voice/Live has sr-only text or overlaps geometrically (Issue #12)', async () => {
    const env = createHarness()
    const slotWrap = env.composer.appendChild(env.doc.createElement('div'))
    const hiddenSend = slotWrap.appendChild(env.doc.createElement('button'))
    hiddenSend.setAttribute('data-testid', 'send-button')
    hiddenSend.style.opacity = '0'
    hiddenSend.getBoundingClientRect = () => ({ left: 926, right: 958, top: 198, bottom: 230, width: 32, height: 32 })

    // Live button has non-empty sr-only textContent + SVG + same bounding rect!
    const liveBtn = slotWrap.appendChild(env.doc.createElement('div'))
    liveBtn.setAttribute('role', 'button')
    liveBtn.appendChild(env.doc.createElement('svg'))
    const sr = liveBtn.appendChild(env.doc.createElement('span'))
    sr.textContent = 'Live voice'
    liveBtn.getBoundingClientRect = () => (
      liveBtn.hasAttribute('data-agy-supplier-hidden-anchor')
        ? { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }
        : { left: 926, right: 958, top: 198, bottom: 230, width: 32, height: 32 }
    )

    // Separate overlapping native overlay button at the exact same coordinates
    const overlayMic = env.composer.appendChild(env.doc.createElement('button'))
    overlayMic.setAttribute('aria-label', 'Voice input overlay')
    overlayMic.getBoundingClientRect = () => (
      overlayMic.hasAttribute('data-agy-supplier-hidden-anchor')
        ? { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }
        : { left: 928, right: 956, top: 200, bottom: 228, width: 28, height: 28 }
    )

    pickFirstSupplierModel(env)
    await env.sendText('check overlap fix')

    const stopBtn = env.composer.querySelector('[data-agy-supplier-composer-stop]')
    assert.ok(stopBtn)
    assert.equal(liveBtn.getAttribute('data-agy-supplier-hidden-anchor'), 'true', 'visible Live [role=button] with textContent must be hidden, not skipped for opacity:0 send-button')
    // Geometric check runs against stopBtn.getBoundingClientRect
    stopBtn.getBoundingClientRect = () => ({ left: 926, right: 958, top: 198, bottom: 230, width: 32, height: 32 })
    env.listeners.doc.find(l => l.type === 'input').fn({ target: env.editor })
    assert.equal(overlayMic.getAttribute('data-agy-supplier-hidden-anchor'), 'true', 'geometric overlap guard must hide overlapping native button')
    const reqId = env.bridgeCalls.find(c => c.type === 'complete').requestId
    env.sandbox.__agySupplierHost.complete(reqId, 'done', 'convA', '')
    assert.equal(liveBtn.hasAttribute('data-agy-supplier-hidden-anchor'), false)
    assert.equal(overlayMic.hasAttribute('data-agy-supplier-hidden-anchor'), false)
    env.cleanup()
  })

  it('persists conversation history & selection to sidecar disk and hydrates after restart on a new port (Issue #12)', async () => {
    const env1 = createHarness()
    pickFirstSupplierModel(env1)
    await env1.sendText('persisted prompt')
    const compCall = env1.bridgeCalls.find(c => c.type === 'complete')
    env1.sandbox.__agySupplierHost.complete(compCall.requestId, 'persisted answer', 'convA', '')
    const savedCall = [...env1.allBridgeCalls].reverse().find(c => c.type === 'saveHistory' && c.conversationId === 'convA')
    assert.ok(savedCall && savedCall.turns.length === 1 && savedCall.turns[0].answer === 'persisted answer')
    const uiCall = [...env1.allBridgeCalls].reverse().find(c => c.type === 'saveUiState' && c.conversationId === 'convA')
    assert.equal(uiCall.selectedRef, 'p1::glm-5.3')
    env1.cleanup()

    // Simulate Antigravity restart on a new localhost port -> completely empty localStorage
    const env2 = createHarness({ initialPath: '/c/convA' })
    assert.equal(env2.sandbox.__agySupplier.state().selected, null)
    const loadCall = env2.allBridgeCalls.find(c => c.type === 'loadHistory' && c.conversationId === 'convA')
    assert.ok(loadCall, 'startup on new port must request loadHistory from sidecar')
    env2.sandbox.__agySupplier.hydrateUiState({ lastSelection: 'p1::glm-5.3', selections: { convA: 'p1::glm-5.3' }, reasoning: {} })
    env2.sandbox.__agySupplierHost.hydrateHistory('convA', savedCall.turns, 'p1::glm-5.3')

    assert.equal(env2.sandbox.__agySupplier.state().selected?.ref, 'p1::glm-5.3')
    assert.match(env2.projected()[0].step.value.userResponse, /persisted prompt/)
    assert.match(env2.projected()[1].step.value.response, /persisted answer/)
    env2.cleanup()
  })

  it('inherits the disk default only on a confirmed empty conversation, respecting native choices (#24)', async () => {
    const ref = 'p1::glm-5.3'
    for (const scenario of ['empty', 'native', 'explicit', 'supplier', 'lateHistory', 'unknown']) {
      const env = createHarness()
      try {
        const api = env.sandbox.__agySupplier
        if (scenario === 'native') env.setFakeSteps([{ type: 'USER_INPUT' }])
        if (scenario === 'unknown') env.composer.__reactFiber$test = null
        const hydrate = () => api.hydrateHistory('convA', scenario === 'supplier' ? [{ id: 'old', prompt: 'hello', answer: 'ok' }] : [])
        if (scenario !== 'lateHistory') hydrate()
        api.hydrateUiState({ lastSelection: ref, selections: scenario === 'explicit' ? { convA: '' } : {} })
        if (scenario === 'lateHistory') hydrate()
        await new Promise(resolve => setTimeout(resolve, 0))
        const inherit = ['empty', 'lateHistory'].includes(scenario)
        assert.equal(api.state().selected?.ref, inherit ? ref : undefined, scenario)
        if (inherit) {
          assert.equal(env.localStorage.getItem('agySupplierSelection:convA'), ref)
          assert.equal(env.allBridgeCalls.find(c => c.type === 'saveUiState').selectedRef, ref)
        }
      } finally { env.cleanup() }
    }
  })

  it('auto-detects active project workspace from Redux store and passes payload.cwd (Issue #14)', async () => {
    const env = createHarness()
    const prevFiber = env.composer.__reactFiber$test
    env.composer.__reactFiber$test = {
      memoizedState: { memoizedState: env.pair },
      tag: 10,
      memoizedProps: {
        value: {
          ...prevFiber.memoizedProps.value,
          store: {
            getState: () => ({
              sidebarProjects: {
                projects: [{ id: 'proj1', folderUris: ['file:///D%3A/my-app'], cascadeIds: ['convA'] }],
              },
            }),
          },
        },
      },
      return: null,
    }
    pickFirstSupplierModel(env)
    await env.sendText('edit local file')
    const req = env.bridgeCalls.find(c => c.type === 'complete')
    assert.equal(req.cwd, 'file:///D:/my-app')
    assert.equal(req.sessionPermissions, undefined)
    env.cleanup()
  })

  it('forwards the conversation-level Turbo permission preset as payload.sessionPermissions', async () => {
    const env = createHarness()
    const prevFiber = env.composer.__reactFiber$test
    env.composer.__reactFiber$test = {
      memoizedState: { memoizedState: env.pair },
      tag: 10,
      memoizedProps: {
        value: {
          ...prevFiber.memoizedProps.value,
          store: {
            getState: () => ({
              conversation: { settings: { nested: { permissionPreset: 'AGENT_PERMISSION_PRESET_TURBO', nonWorkspaceFileAccessPolicy: 'AGENT_SETTING_POLICY_ALLOW' } } },
            }),
          },
        },
      },
      return: null,
    }
    pickFirstSupplierModel(env)
    await env.sendText('read other repo')
    const req = env.bridgeCalls.find(c => c.type === 'complete')
    assert.deepEqual(req.sessionPermissions, {
      permissionPreset: 'AGENT_PERMISSION_PRESET_TURBO',
      nonWorkspaceFileAccessPolicy: 'AGENT_SETTING_POLICY_ALLOW',
    })
    env.cleanup()
  })

  it('idle polling preserves the model and effort DOM but repairs changed controls', () => {
    const env = createHarness({ preferredLocale: 'zh-CN' })
    try {
      pickFirstSupplierModel(env)
      const pill = env.trigger.parentElement.querySelector('[data-agy-supplier-trigger-effort]')
      const text = pill.firstChild
      const writes = []
      for (const el of [env.trigger, pill, env.trigger.parentElement, env.trigger.querySelector('[data-agy-label]')]) {
        const set = el.setAttribute.bind(el)
        el.setAttribute = (key, value) => { writes.push(key); set(key, value) }
      }
      env.sandbox.runHealthTick()
      env.sandbox.runHealthTick()
      assert.deepEqual(writes, [])
      assert.equal(pill.firstChild, text)
      env.trigger.removeAttribute('data-agy-supplier-active')
      pill.textContent = 'stale'
      env.sandbox.runHealthTick()
      assert.equal(env.trigger.getAttribute('data-agy-supplier-active'), 'true')
      assert.match(pill.textContent, /默认/)
    } finally { env.cleanup() }
  })

  it('attaches reasoning effort pill directly after selected model trigger and supports unified external executor submenu', () => {
    const env = createHarness({ preferredLocale: 'zh-CN' })
    assert.equal(env.panel.querySelectorAll('[data-agy-supplier-provider]').length, 1)
    assert.equal(env.panel.querySelector('[data-agy-supplier-item]'), null)
    pickFirstSupplierModel(env)

    const effortPill = env.trigger.parentElement.querySelector('[data-agy-supplier-trigger-effort]')
    assert.ok(effortPill, 'effort pill should attach after model trigger')
    const triggerKids = env.trigger.parentElement.children
    assert.equal(triggerKids[triggerKids.indexOf(env.trigger) + 1], effortPill)
    assert.match(effortPill.textContent, /默认/)

    env.clickEl(effortPill)
    const portal = env.doc.querySelector('[data-agy-supplier-effort-portal]')
    assert.ok(portal)
    env.clickEl(portal.querySelector('[data-agy-supplier-effort="high"]'))
    assert.equal(env.sandbox.__agySupplier.state().reasoning, 'high')
    assert.match(effortPill.textContent, /高/)
    assert.equal(env.doc.querySelector('[data-agy-supplier-effort-portal]'), null)

    const execTrigger = env.panel.querySelector('[data-agy-supplier-exec-trigger]')
    assert.ok(execTrigger)
    env.clickEl(execTrigger)
    const execPortal = env.doc.querySelector('[data-agy-supplier-portal]')
    assert.ok(execPortal)
    const execOpt = execPortal.querySelector('[data-agy-supplier-exec-item][data-ref="p1::glm-5.3"]')
    assert.ok(execOpt)
    env.clickEl(execOpt)
    assert.equal(env.sandbox.__agySupplier.state().mixConfig.orchestratorExecutor, 'p1::glm-5.3')
    assert.equal(env.bridgeCalls.at(-1).orchestratorExecutor, 'p1::glm-5.3')

    env.sandbox.__agySupplier.dispose()
    assert.equal(env.doc.querySelector('[data-agy-supplier-trigger-effort]'), null)
    env.cleanup()
  })

  it('anchors supplier history before later native turns without changing source indices', () => {
    const env = createHarness()
    const steps = ['userInput', 'plannerResponse', 'userInput'].map(k => ({ step: { case: k } }))
    env.setFakeSteps(steps)
    env.sandbox.__agySupplierHost.hydrateHistory('convA', [{ id: 's', nativeStep: 2, prompt: 'question', answer: 'answer' }])
    assert.equal(env.projected()[2].step.value.userResponse, 'question')
    assert.equal(env.projected()[4], steps[2])
    assert.equal(steps.length, 3)
    env.cleanup()
  })

  it('renders model-specific reasoning options, hides controls for non-reasoning models, and resets invalid stored effort on switch', () => {
    const catalog = [
      {
        id: 'p1',
        name: 'workbuddy',
        models: [
          { ref: 'p1::glm-5.3', label: 'workbuddy / glm-5.3', provider: 'workbuddy', model: 'glm-5.3', reasoningEfforts: ['minimal', 'low', 'medium', 'high', 'max'] },
          { ref: 'p1::dm-auto', label: 'workbuddy / dm-auto', provider: 'workbuddy', model: 'dm-auto', reasoningEfforts: [] },
        ],
      },
      {
        id: 'local-qwen4',
        name: '本地 Qwen4',
        models: [
          { ref: 'local-qwen4::qwen4-35b-a3b', label: '本地 Qwen4 / qwen4-35b-a3b', provider: '本地 Qwen4', model: 'qwen4-35b-a3b', reasoningEfforts: ['off', 'low', 'high', 'xhigh'] },
        ],
      },
    ]
    const env = createHarness({
      preferredLocale: 'zh-CN',
      seedLocalStorage: { 'agySupplierReasoning:local-qwen4::qwen4-35b-a3b': 'medium' },
    })
    try {
      env.sandbox.__agySupplier.setCatalog(catalog)
      // 1. Pick glm-5.3 -> reopen submenu & check inline strip shows minimal..max (no off, no xhigh)
      env.clickEl(env.panel.querySelectorAll('[data-agy-supplier-provider]')[0])
      env.clickEl(env.doc.querySelector('[data-agy-supplier-portal] [data-ref="p1::glm-5.3"]'))
      env.clickEl(env.panel.querySelectorAll('[data-agy-supplier-provider]')[0])
      const glmLabels = env.doc.querySelectorAll('[data-agy-supplier-portal] [data-agy-supplier-effort]').map(b => b.textContent)
      assert.deepEqual(glmLabels, ['默认', '极低', '低', '中', '高', '最高'])

      // 2. Pick dm-auto (reasoningEfforts: []) -> effort pill & inline effort strip hidden
      env.clickEl(env.doc.querySelector('[data-agy-supplier-portal] [data-ref="p1::dm-auto"]'))
      assert.equal(env.doc.querySelector('[data-agy-supplier-trigger-effort]'), null)
      env.clickEl(env.panel.querySelectorAll('[data-agy-supplier-provider]')[0])
      assert.equal(env.doc.querySelector('[data-agy-supplier-portal] [data-agy-supplier-effort-row]'), null)

      // 3. Pick qwen4-35b-a3b -> invalid 'medium' from localStorage resets to '', options show 默认/关闭/低/高/极高
      env.clickEl(env.panel.querySelectorAll('[data-agy-supplier-provider]')[1])
      env.clickEl(env.doc.querySelector('[data-agy-supplier-portal] [data-ref="local-qwen4::qwen4-35b-a3b"]'))
      assert.equal(env.sandbox.__agySupplier.state().reasoning, '')
      env.clickEl(env.panel.querySelectorAll('[data-agy-supplier-provider]')[1])
      const qwenInlineLabels = env.doc.querySelectorAll('[data-agy-supplier-portal] [data-agy-supplier-effort]').map(b => b.textContent)
      assert.deepEqual(qwenInlineLabels, ['默认', '关闭', '低', '高', '极高'])

      const pill = env.trigger.parentElement.querySelector('[data-agy-supplier-trigger-effort]')
      assert.ok(pill)
      env.clickEl(pill)
      const popLabels = env.doc.querySelectorAll('[data-agy-supplier-effort-portal] [data-agy-supplier-effort]').map(b => b.textContent)
      assert.deepEqual(popLabels, ['默认', '关闭', '低', '高', '极高'])
    } finally {
      env.cleanup()
    }
  })

  it('supports selecting and syncing reasoning effort for orchestrator external executor', () => {
    const catalog = [
      {
        id: 'p1',
        name: 'workbuddy',
        models: [
          { ref: 'p1::glm-5.3', label: 'workbuddy / glm-5.3', provider: 'workbuddy', model: 'glm-5.3', reasoningEfforts: ['minimal', 'low', 'medium', 'high', 'max'] },
          { ref: 'p1::dm-auto', label: 'workbuddy / dm-auto', provider: 'workbuddy', model: 'dm-auto', reasoningEfforts: [] },
        ],
      },
    ]
    const env = createHarness({ preferredLocale: 'zh-CN' })
    try {
      env.sandbox.__agySupplier.setCatalog(catalog)
      const execTrigger = env.panel.querySelector('[data-agy-supplier-exec-trigger]')
      env.clickEl(execTrigger)
      const portal = env.doc.querySelector('[data-agy-supplier-portal]')
      assert.ok(portal)

      // 1. Select p1::glm-5.3 -> submenu stays open and displays inline effort strip for executor
      env.clickEl(portal.querySelector('[data-agy-supplier-exec-item][data-ref="p1::glm-5.3"]'))
      assert.equal(env.sandbox.__agySupplier.state().mixConfig.orchestratorExecutor, 'p1::glm-5.3')
      const execEffortBtns = env.doc.querySelectorAll('[data-agy-supplier-portal] [data-agy-supplier-effort-scope="executor"]')
      assert.deepEqual(execEffortBtns.map(b => b.textContent), ['默认', '极低', '低', '中', '高', '最高'])

      // 2. Pick high -> updates mixConfig, sends bridge message, shows badge on execTrigger
      env.clickEl(env.doc.querySelector('[data-agy-supplier-portal] [data-agy-supplier-effort-scope="executor"][data-agy-supplier-effort="high"]'))
      assert.equal(env.sandbox.__agySupplier.state().mixConfig.orchestratorExecutorReasoning, 'high')
      assert.equal(env.bridgeCalls.at(-1).orchestratorExecutorReasoning, 'high')
      assert.equal(env.panel.querySelector('[data-agy-supplier-exec-trigger] [data-agy-supplier-effort-badge]')?.textContent, '高')

      // 3. Switch to non-reasoning model -> clears unsupported effort and closes submenu
      env.clickEl(env.doc.querySelector('[data-agy-supplier-portal] [data-agy-supplier-exec-item][data-ref="p1::dm-auto"]'))
      assert.equal(env.sandbox.__agySupplier.state().mixConfig.orchestratorExecutor, 'p1::dm-auto')
      assert.equal(env.sandbox.__agySupplier.state().mixConfig.orchestratorExecutorReasoning, undefined)
      assert.equal(env.doc.querySelector('[data-agy-supplier-portal]'), null)

      // 4. Sidecar setMixConfig push clearing reasoning resets local state
      env.sandbox.__agySupplier.setMixConfig({ blindReviewMix: false, swarmMix: false, chatToolsMode: 'web_readonly', orchestratorExecutor: 'p1::glm-5.3', orchestratorExecutorReasoning: 'medium' })
      assert.equal(env.sandbox.__agySupplier.state().mixConfig.orchestratorExecutorReasoning, 'medium')
      env.sandbox.__agySupplier.setMixConfig({ blindReviewMix: false, swarmMix: false, chatToolsMode: 'web_readonly', orchestratorExecutor: 'p1::glm-5.3' })
      assert.equal(env.sandbox.__agySupplier.state().mixConfig.orchestratorExecutorReasoning, undefined)
    } finally {
      env.cleanup()
    }
  })

  it('keeps links unchanged for native rendering and does not invoke a custom link handler', async () => {
    const env = createHarness()
    pickFirstSupplierModel(env)
    await env.sendText('links')
    const text = '[local](file:///tmp/demo) https://example.org'
    env.sandbox.__agySupplierHost.complete(env.bridgeCalls[0].requestId, text, 'convA')
    assert.equal(env.projected().at(-1).step.value.response, text)
    assert.equal(env.bridgeCalls.length, 1)
    env.cleanup()
  })

  it('retains prior prompt, tool trace summary, and error status in context after interrupted or failed turns', async () => {
    const env = createHarness({
      seedLocalStorage: {
        'agySupplierHistory:convA': JSON.stringify([
          {
            id: 't_interrupted',
            prompt: '创建一个三维微缩场景',
            answer: '',
            error: '连接已中断或页面已刷新，请求未完成',
            nativeCountAtSend: 0,
            pending: false,
            tools: [
              { name: 'write_file', args: { path: 'src/scene.js' }, status: 'ok', summary: '写入 src/scene.js' },
              { name: 'run_command', args: { command: 'npm run build' }, status: 'ok', summary: 'exit=0' },
            ],
          },
          {
            id: 't_len_err',
            prompt: '继续完善材质',
            answer: '',
            error: '响应已达到长度限制，请继续提问或缩小请求范围。',
            nativeCountAtSend: 0,
            pending: false,
            tools: [],
          },
          {
            id: 't_empty_stopped',
            prompt: '取消的无输出消息',
            answer: '',
            stopped: true,
            nativeCountAtSend: 0,
            pending: false,
          },
        ]),
      },
    })
    try {
      pickFirstSupplierModel(env)
      await env.sendText('继续')
      const sent = env.bridgeCalls.at(-1).messages
      assert.deepEqual(sent.map(m => m.role), ['user', 'assistant', 'user', 'assistant', 'user'])
      assert.equal(sent[0].content, '创建一个三维微缩场景')
      assert.match(sent[1].content, /write_file \[ok\] -> 写入 src\/scene\.js/)
      assert.match(sent[1].content, /run_command \[ok\] -> exit=0/)
      assert.doesNotMatch(sent[1].content, /npm run build/)
      assert.match(sent[1].content, /连接已中断或页面已刷新/)
      assert.equal(sent[2].content, '继续完善材质')
      assert.match(sent[3].content, /响应已达到长度限制/)
      assert.equal(sent[4].content, '继续')
    } finally {
      env.cleanup()
    }
  })

  it('extracts Antigravity protobuf Uint8Array & file:// media attachments (Issue #16) and syncs SSH remote context (Issue #15)', async () => {
    const env = createHarness({ preferredLocale: 'zh-CN' })
    try {
      pickFirstSupplierModel(env)
      // 1. Protobuf oneof payload: { case: 'inlineData', value: Uint8Array } with PNG header, no text prompt
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
      let mediaList = [
        { mimeType: 'image/png', payload: { case: 'inlineData', value: pngBytes } },
        { mimeType: 'image/png', uri: 'file:///C:/Users/dev/shot.png' },
      ]
      let cleared = false
      env.composer.__reactFiber$test.memoizedProps.value.inputBoxRef = {
        current: {
          getMediaAttachments: () => mediaList,
          setMediaAttachments: next => { mediaList = next; cleared = true },
        },
      }
      await env.sendText('')
      const req = env.bridgeCalls.find(c => c.type === 'complete')
      assert.ok(req, 'image-only protobuf upload should dispatch request')
      assert.equal(req.images.length, 1)
      assert.ok(req.images[0].startsWith('data:image/png;base64,'))
      assert.deepEqual(req.imageUris, ['file:///C:/Users/dev/shot.png'])
      assert.equal(cleared, true)

      // 2. SSH remote window title triggers SSH menu notice and syncs remoteHost to sidecar
      env.doc.title = 'my-project (SSH: ubuntu-24) - Antigravity'
      env.sandbox.__agySupplier.setCatalog([
        { id: 'p1', name: 'workbuddy', models: [{ ref: 'p1::glm-5.3', label: 'workbuddy / glm-5.3', provider: 'workbuddy', model: 'glm-5.3' }] },
      ])
      env.sandbox.__agySupplier.ping()
      const sshNote = env.panel.querySelector('[data-agy-supplier-ssh-note]')
      assert.ok(sshNote)
      assert.match(sshNote.textContent, /ubuntu-24/)
    } finally {
      env.cleanup()
    }
  })
})

describe('native history boundaries', () => {
  it('keeps provider counts through reload and separates latest context from cumulative usage', async () => {
    let provider
    const metrics = { apiVersion:1, registerProvider(p) { provider = p; return { invalidate() {}, dispose() {} } } }
    const env = createHarness({metrics})
    try {
      pickFirstSupplierModel(env)
      await env.sendText('measure')
      const id = env.bridgeCalls[0].requestId
      const host = env.sandbox.__agySupplierHost
      const snapshot = conversationId => provider.getSnapshot({conversationId})
      assert.equal(host.metrics(id, 'convB', 0, {input: 10, output: 10}), false)
      host.metrics(id, 'convA', 0, {input: 100, output: 10, generation: 500, tps: 20, estimated: true})
      assert.equal(snapshot('convA').contextWindow.estimated, true)
      host.metrics(id, 'convA', 0, {input: 120, output: 10, generation: 500, tps: 20})
      host.metrics(id, 'convA', 1, {input: 250, output: 40, generation: 1000, tps: 40, cached: 200, responseModel: 'actual-v1',
        breakdown: [{key:'tools',label:'read_file',tokens:100},{key:'messages',label:'用户输入',tokens:150},
          {key:'messages',label:'本次输出',tokens:40},{key:'messages',label:'invalid',tokens:99}]})
      host.complete(id, 'answer', 'convA')
      const rows = compactTurns(JSON.parse(env.localStorage.getItem('agySupplierHistory:convA')))
      assert.equal(rows[0].metrics.length, 2)
      assert.equal(snapshot('convB'), null)
      const other = createHarness({metrics,seedLocalStorage:{'agySupplierHistory:convA':JSON.stringify(rows)}})
      try {
        pickFirstSupplierModel(other)
        const data = snapshot('convA')
        assert.equal(data.contextWindow.usedTokens, 250)
        assert.equal(data.contextWindow.cacheReadTokens, 200)
        assert.equal(data.contextWindow.inputTokens, 50)
        assert.equal(data.contextWindow.categories.every(c => c.estimated), true)
        assert.equal(data.contextWindow.categories.find(c=>c.key==='messages').children.length, 1)
        assert.equal(data.requests.length, 2)
        assert.equal(data.requests[0].cacheReadTokens, undefined)
        assert.equal(data.requests[1].inputTokens, 50)
        assert.equal(data.requests[1].responseModel, 'actual-v1')
        assert.equal(data.telemetry.partialCoverage, false)
        assert.equal(data.telemetry.cachePartialCoverage, true)
        assert.equal(data.telemetry.totalTokens, 420)
        assert.equal(data.telemetry.latestTps, 40)
        assert.equal(data.telemetry.tps, 33.3)
      } finally { other.cleanup() }
    } finally { env.cleanup() }
  })

  it('follows native resize, respects reading intent and ignores frames after navigation', async () => {
    const env = createHarness()
    const { sandbox, thread, view, composer } = env
    const frames = new Map(), events = {}
    let seq = 0, resize, signal
    const paint = () => {
      while (frames.size) {
        const [id, cb] = frames.entries().next().value
        frames.delete(id)
        cb()
      }
    }
    try {
      view.appendChild(composer)
      thread.setAttribute('data-testid', 'autoscroll-viewport')
      const following = () => view.hasAttribute('data-agy-supplier-following')
      let arrowClick
      view.addEventListener = (name, fn) => { if (name === 'click') arrowClick = fn }
      thread.isConnected = true
      thread.scrollHeight = 800
      thread.addEventListener = (name, fn, opts) => { events[name] = fn; signal = opts.signal }
      sandbox.AbortController = AbortController
      sandbox.ResizeObserver = class { constructor(fn) { resize = fn } observe() {} disconnect() {} }
      sandbox.requestAnimationFrame = fn => { frames.set(++seq, fn); return seq }
      sandbox.cancelAnimationFrame = id => frames.delete(id)
      pickFirstSupplierModel(env)
      await env.sendText('follow')
      paint()
      assert.equal(thread.scrollTop, 700)
      assert.equal(following(), true)
      thread.scrollHeight = 950
      thread.scrollTop = 666
      events.scroll()
      resize(); resize()
      assert.equal(frames.size, 1)
      paint()
      assert.equal(thread.scrollTop, 850)
      events.wheel({ deltaY: -200 })
      thread.scrollTop = 650
      events.scroll()
      thread.scrollHeight = 1200
      resize(); paint()
      assert.equal(thread.scrollTop, 650)
      assert.equal(following(), false)
      events.wheel({ deltaY: 420 })
      thread.scrollTop = 1070
      events.scroll(); paint()
      assert.equal(thread.scrollTop, 1100)
      assert.equal(following(), true)
      thread.getBoundingClientRect = () => ({ top: 10 })
      let y = 1200
      const tool = { isConnected: true, matches: () => false, getBoundingClientRect: () => ({ top: y - thread.scrollTop }) }
      const target = { closest: () => tool }
      events.click({ target, isTrusted: false })
      assert.equal(following(), true)
      events.click({ target, isTrusted: true })
      thread.scrollHeight = 1300
      resize(); paint()
      assert.equal(thread.scrollTop, 1100)
      assert.equal(following(), false)
      y += 45
      resize(); paint()
      assert.equal(thread.scrollTop, 1145)
      const clickArrow = (parentElement, side = 'bottom-4') => arrowClick({ target: { closest: selector =>
        selector === 'button.agy-scroll-bottom' ? { parentElement, classList: { contains: c => c === side } } : null } })
      clickArrow(thread)
      assert.equal(following(), false)
      clickArrow(view)
      paint()
      assert.equal(following(), true)
      assert.equal(thread.scrollTop, 1200)
      clickArrow(view, 'top-4'); paint()
      assert.equal(following(), false)
      thread.scrollTop = 10
      events.scroll(); paint()
      assert.equal(thread.scrollTop, 10)
      sandbox.__agySupplierHost.complete(env.bridgeCalls[0].requestId, 'done', 'convA')
      paint()
      assert.equal(thread.scrollTop, 10)
      clickArrow(view); paint()
      for (const height of [1550, 1700, 1670]) {
        thread.scrollHeight = height
        resize(); paint()
        assert.ok(Math.abs(height - thread.clientHeight - thread.scrollTop) <= 2)
      }
      events.wheel({ deltaY: 100 })
      thread.scrollTop = 1190
      events.scroll()
      env.location.pathname = '/conversation/convB'
      paint()
      assert.equal(thread.scrollTop, 1190)
      sandbox.__agySupplier.dispose()
      assert.equal(signal.aborted, true)
      assert.equal(following(), false)
    } finally { env.cleanup() }
  })

  it('recovers a projected cursor past an empty native tail without editing the source', () => {
    const env = createHarness()
    try {
      const raw = { stepsSlice: { startIndex: 43 }, totalStepsLength: 0, stepsInSlice: [] }
      const base = { conversationId: 'convA', fullyIdle: true, trajectorySlice: raw }
      env.pair.trueState.getState = () => ({ agentState: base })
      const turns = [5, 5, 2, 23].map((n, i) => ({ id: 'q' + i, prompt: 'q', answer: 'a',
        nativeStep: i < 2 ? undefined : 0, tools: Array.from({ length: n }, (_, j) => ({ name: 'read', id: `${i}-${j}`, status: 'ok' })) }))
      env.sandbox.__agySupplierHost.hydrateHistory('convA', turns)
      const slice = env.pair.optimisticState.getState().agentState.trajectorySlice
      assert.equal(slice.stepsSlice.startIndex, 0)
      assert.equal(slice.totalStepsLength, 43)
      assert.equal(slice.stepsInSlice.length, 43)
      assert.equal(raw.stepsSlice.startIndex, 43)
      assert.equal(raw.totalStepsLength, 0)
      assert.equal(env.projected().filter(x => x.step.case === 'userInput').length, 4)
    } finally { env.cleanup() }
  })

  it('keeps distinct keys across 120 persisted turns, pagination, duplicate hydration and quota pressure', () => {
    const env = createHarness()
    try {
      const turns = compactTurns(Array.from({ length: 120 }, (_, i) => ({
        id: `turn-${i}`, prompt: 'q', answer: `answer-${i}`, at: i, nativeStep: i, trajectoryId: 'branch',
      })))
      assert.equal(turns.length, 120)
      const base = { conversationId: 'convA', fullyIdle: true, trajectorySlice: {
        trajectoryId: 'branch', totalStepsLength: 119, stepsSlice: { startIndex: 100 },
        stepsInSlice: Array.from({ length: 19 }, () => ({ type: 15 })),
      } }
      env.pair.trueState.getState = () => ({ agentState: base })
      const set = env.localStorage.setItem
      env.localStorage.setItem = (k, v) => {
        if (k.startsWith('agySupplierHistory:') && JSON.parse(v).length > 20) throw Error('quota exceeded')
        set(k, v)
      }
      env.sandbox.__agySupplierHost.hydrateHistory('convA', [...turns, turns[119]])
      assert.equal(env.projected().length, 59)
      const projectedPage = env.pair.optimisticState.getState().agentState.trajectorySlice
      assert.equal(projectedPage.totalStepsLength, 159)
      assert.equal(base.trajectorySlice.totalStepsLength, 119)
      assert.equal(projectedPage.stepsSlice.startIndex, 100)
      base.trajectorySlice.stepsSlice.startIndex = 0
      base.trajectorySlice.stepsInSlice = Array.from({ length: 119 }, () => ({ type: 15 }))
      env.sandbox.__agySupplierHost.hydrateHistory('convA', [])
      const projected = env.projected().filter(x => x.metadata)
      assert.equal(projected.length, 240)
      assert.equal(new Set(projected.map(x => x.metadata.sourceTrajectoryStepInfo.stepIndex)).size, 240)
      assert.equal(projected[1].step.value.response, 'answer-0')
      assert.equal(projected.at(-1).step.value.response, 'answer-119')
    } finally { env.cleanup() }
  })

  it('preserves official settings and excludes other branches, private reasoning, raw arguments and pending work', async () => {
    const env = createHarness()
    try {
      const svc = env.composer.__reactFiber$test.memoizedProps.value
      const original = svc.sendUserCascadeMessage = async payload => payload
      env.sandbox.__agySupplierHost.hydrateHistory('convA', [
        { id: 'ok', answer: 'known', trace: 'hidden', tools: [{ name: 'read_file', args: { path: 'private' }, status: 'ok' }] },
        { id: 'other', trajectoryId: 'foreign', answer: 'other branch' },
        { id: 'gone', nativeStep: 10, answer: 'future' },
      ])
      pickFirstSupplierModel(env)
      await env.sendText('pending work')
      const payload = { cascadeId: 'convA', items: [{ chunk: { case: 'text', value: 'next' } }],
        cascadeConfig: { plannerConfig: { planModel: 12, promptSectionCustomizationConfig: { appendPromptSections: [{ title: 'original' }] } } } }
      const other = { ...payload, cascadeId: 'convB' }
      assert.equal(await svc.sendUserCascadeMessage(other), other)
      const previous = svc.sendUserCascadeMessage
      const replacement = svc.sendUserCascadeMessage = async request => previous(request)
      const sent = await svc.sendUserCascadeMessage(payload)
      assert.equal(env.sandbox.__agySupplier.state().handoff.attached, 1)
      const planner = sent.cascadeConfig.plannerConfig
      assert.equal(planner.planModel, 12)
      const sections = planner.promptSectionCustomizationConfig.appendPromptSections
      assert.equal(sections[0].title, 'original')
      assert.equal(sections.length, 2)
      assert.match(sections[1].content, /known/)
      assert.doesNotMatch(sections[1].content, /private|hidden|foreign|other branch|future|pending work/)
      assert.equal(payload.cascadeConfig.plannerConfig.promptSectionCustomizationConfig.appendPromptSections.length, 1)
      assert.equal((await svc.sendUserCascadeMessage(sent)).cascadeConfig.plannerConfig.promptSectionCustomizationConfig.appendPromptSections.length, 2)
      env.cleanup()
      assert.equal(svc.sendUserCascadeMessage, replacement)
      assert.equal(await svc.sendUserCascadeMessage(payload), payload)
    } finally { env.cleanup() }
  })

  it('leaves a host-owned optimistic update intact on disconnect', () => {
    const env = createHarness()
    env.sandbox.__agySupplierHost.hydrateHistory('convA', [{ id: 'x', answer: 'a' }])
    const host = { agentState: { trajectorySlice: { stepsInSlice: [{ type: 14 }] } } }
    env.pair.optimisticState.setState(host)
    env.cleanup()
    assert.equal(env.pair.optimisticState.getState(), host)
  })
})

it('reports only live turn IDs and terminal outcomes through optional activity v1', async () => {
  const events = []
  const env = createHarness({ activity: { apiVersion: 1, registerProvider({ apiVersion }) {
    assert.equal(apiVersion, 1)
    return {
      start: (...args) => events.push(['start', ...args]),
      finish: (...args) => events.push(['finish', ...args]),
      dispose: () => events.push(['dispose']),
    }
  } } })
  try {
    pickFirstSupplierModel(env)
    const host = env.sandbox.__agySupplierHost
    for (const outcome of ['completed', 'error', 'canceled']) {
      await env.sendText('test prompt')
      const id = env.bridgeCalls.filter(c => c.type === 'complete').at(-1).requestId
      if (outcome === 'completed') host.complete(id, 'answer', 'convA')
      else if (outcome === 'error') host.error(id, 'error', 'convA')
      else host.stopped(id, 'convA')
      assert.equal(host.complete(id, 'duplicate', 'convA'), false)
      assert.deepEqual(events.splice(0), [['start', 'convA', id], ['finish', 'convA', id, outcome]])
    }
  } finally { env.cleanup() }
  assert.deepEqual(events, [['dispose']])
})

it('keeps native turn keys inside the render range without replaying disclosure clicks', async () => {
  const env = createHarness()
  try {
    const raw = { trajectoryId: 'branch', stepsSlice: { startIndex: 3677, endIndexExclusive: 3722 },
      totalStepsLength: 3722, stepsInSlice: Array.from({ length: 45 }, () => ({ type: 15 })) }
    const base = { conversationId: 'convA', fullyIdle: true, trajectorySlice: raw }
    env.pair.trueState.getState = () => ({ agentState: base })
    const host = env.sandbox.__agySupplierHost
    const turns = Array.from({ length: 4 }, (_, i) => ({ id: `t${i}`, nativeStep: 3722, prompt: 'q', answer: 'a',
      steps: [{ answerEnd: 0, end: 3 }], tools: Array.from({ length: 81 }, (_, j) => ({ name: 'read', id: `${j}` })) }))
    host.hydrateHistory('convA', turns)
    const first = env.projected().slice(45)
    assert.equal(first.length, 332)
    base.trajectorySlice = { ...raw, stepsSlice: { startIndex: 3722 }, stepsInSlice: [] }
    for (let i = 0; i < 12; i++) {
      host.hydrateHistory('convA', [])
      const view = env.pair.optimisticState.getState().agentState.trajectorySlice
      assert.equal(view.totalStepsLength, 4054)
      assert.equal(view.stepsSlice.endIndexExclusive, 4054)
      assert.equal(raw.stepsSlice.endIndexExclusive, 3722)
      assert.equal(base.trajectorySlice.totalStepsLength, 3722)
      assert.equal(view.stepsInSlice.length, 377)
      first.forEach((step, j) => {
        assert.equal(view.stepsInSlice[45 + j], step)
        assert.equal(step.metadata.sourceTrajectoryStepInfo.stepIndex, 3722 + j)
      })
    }
  } finally { env.cleanup() }
})

describe('legacy supplier history on a paged native conversation', () => {
  function fixture() {
    const env = createHarness()
    const svc = env.composer.__reactFiber$test.memoizedProps.value
    const steps = ['userInput', 'mcpTool', 'plannerResponse', 'userInput', 'userInput', 'plannerResponse'].map((kind, i) => ({
      metadata: { createdAt: { seconds: 10 + i }, executionId: `native-${i}` },
      step: { case: kind, value: { userResponse: `Q${i}`, response: `A${i}` } },
    }))
    const page = { trajectoryId: 'branch', stepsSlice: { startIndex: 4 }, totalStepsLength: 6, stepsInSlice: steps.slice(4) }
    const base = { conversationId: 'convA', fullyIdle: true, trajectorySlice: page }
    env.pair.trueState.getState = () => ({ agentState: base })
    const turns = [
      { id:'previous', prompt:'old', answer:'old answer', nativeCountAtSend:2, at:12500 },
      { id:'odd', prompt:'odd count', answer:'middle answer', nativeCountAtSend:3, at:13500 },
      { id:'recent', prompt:'latest', answer:'latest answer', nativeCountAtSend:5, at:16000, trace:'private trace',
        tools:[{id:'read', name:'read_file', status:'ok', args:{path:'private path'}}] },
      { id:'wrong', prompt:'wrong', answer:'wrong branch', trajectoryId:'foreign', nativeCountAtSend:5 },
      { id:'future', prompt:'future', answer:'future', nativeCountAtSend:99, at:20000 },
    ]
    const hydrate = () => env.sandbox.__agySupplierHost.hydrateHistory('convA', [...turns, turns[1]])
    const users = () => Array.from(env.projected().filter(s => s.step.case === 'userInput'), s => s.step.value.userResponse)
    return { env, svc, steps, base, turns, hydrate, users, full:{trajectory:{trajectoryId:'branch',steps}} }
  }

  it('restores the visible tail once, loads earlier turns in order and reuses positions on send', async () => {
    const { env, svc, steps, base, hydrate, users, full } = fixture()
    try {
      let reads = 0
      svc.getCascadeTrajectory = async () => { reads++; return full }
      hydrate(); hydrate()
      await new Promise(r => setImmediate(r))
      assert.deepEqual(users(), ['odd count','Q4','latest'])
      assert.equal(reads, 1)
      assert.equal(env.projected().filter(s => s.step.case === 'mcpTool').length, 1)
      assert.equal(env.pair.optimisticState.getState().agentState.trajectorySlice.totalStepsLength, 4 + env.projected().length)
      assert.equal(base.trajectorySlice.totalStepsLength, 6)
      assert.ok(!env.allBridgeCalls.some(c => c.type === 'saveHistory'))
      assert.ok(JSON.parse(env.localStorage.getItem('agySupplierHistory:convA')).every(t => t.nativeStep === undefined))
      pickFirstSupplierModel(env)
      await env.sendText('next')
      const call = env.bridgeCalls.find(c => c.type === 'complete')
      assert.deepEqual(call.messages.filter(m => m.role === 'user').map(m => m.content), ['Q0','old','Q3\n\nodd count','Q4','latest','next'])
      assert.doesNotMatch(JSON.stringify(call.messages), /private trace|private path|wrong branch|future/)
      env.sandbox.__agySupplierHost.complete(call.requestId, 'ok', 'convA')
      base.trajectorySlice = { ...base.trajectorySlice, stepsSlice:{startIndex:0}, stepsInSlice:steps }
      hydrate()
      assert.deepEqual(users(), ['Q0','old','Q3','odd count','Q4','latest','next'])
    } finally { env.cleanup() }
  })

  it('uses the same recovered tail for consecutive sends, anchors and official handoff', async () => {
    const { env, svc, base, hydrate, full } = fixture()
    try {
      svc.getCascadeTrajectory = async () => full
      svc.sendUserCascadeMessage = async payload => payload
      hydrate()
      await new Promise(r => setImmediate(r))
      pickFirstSupplierModel(env)
      const empty = { ...base.trajectorySlice, stepsSlice: { startIndex: 6 }, stepsInSlice: [] }
      base.trajectorySlice = empty
      for (const text of ['first', 'second']) {
        await env.sendText(text)
        const call = env.bridgeCalls.filter(c => c.type === 'complete').at(-1)
        assert.equal(call?.messages.at(-1).content, text)
        assert.equal(call.messages.filter(m => m.content.includes('latest answer')).length, 1)
        if (text === 'second') assert.ok(call.messages.some(m => m.content === 'reply first'))
        env.sandbox.__agySupplierHost.complete(call.requestId, 'reply ' + text, 'convA')
        const turn = JSON.parse(env.localStorage.getItem('agySupplierHistory:convA')).at(-1)
        assert.equal(turn.nativeStep, 6)
        assert.equal(turn.predecessor, 'native-5')
        assert.equal(turn.trajectoryId, 'branch')
      }
      const request = await svc.sendUserCascadeMessage({ cascadeId:'convA', items:[{chunk:{case:'text',value:'continue'}}] })
      const sections = request.cascadeConfig.plannerConfig.promptSectionCustomizationConfig.appendPromptSections
      assert.equal(sections.length, 1)
      assert.match(sections[0].content, /old answer[\s\S]*latest answer[\s\S]*reply second/)
      assert.equal(empty.stepsInSlice.length, 0)
      assert.equal(empty.stepsSlice.startIndex, 6)
    } finally { env.cleanup() }
  })

  it('accepts an empty cursor during fetch but rejects real branch, predecessor or range changes', async () => {
    for (const mode of ['empty', 'branch', 'rollback', 'predecessor', 'older', 'failed', 'timeout']) {
      const { env, svc, base, hydrate, full } = fixture()
      try {
        svc.getCascadeTrajectory = async () => full
        hydrate()
        await new Promise(r => setImmediate(r))
        pickFirstSupplierModel(env)
        if (mode === 'timeout') {
          const schedule = env.sandbox.setTimeout
          env.sandbox.setTimeout = (fn, ms) => {
            if (ms !== 8000) return schedule(fn, ms)
            env.sandbox.setTimeout = schedule
            return schedule(fn, 1)
          }
        }
        svc.getCascadeTrajectory = async () => {
          if (mode === 'timeout') return new Promise(() => {})
          const page = base.trajectorySlice
          if (mode === 'failed') throw Error('unavailable')
          if (mode === 'branch') base.trajectorySlice = { ...page, trajectoryId:'other' }
          if (mode === 'rollback') base.trajectorySlice = { ...page, totalStepsLength:5, stepsInSlice:page.stepsInSlice.slice(0,1) }
          if (mode === 'predecessor') base.trajectorySlice = { ...page, stepsInSlice:[page.stepsInSlice[0], {metadata:{executionId:'changed'}}] }
          if (mode === 'older') base.trajectorySlice = { ...page, stepsSlice:{startIndex:0} }
          if (mode === 'empty') base.trajectorySlice = { ...page, stepsSlice:{startIndex:7}, stepsInSlice:[] }
          return full
        }
        await env.sendText('kept draft')
        assert.equal(env.bridgeCalls.filter(c => c.type === 'complete').length, mode === 'empty' ? 1 : 0, mode)
        if (mode !== 'empty') {
          assert.equal(env.editor.textContent, 'kept draft')
          const text = env.doc.querySelector('[data-agy-supplier-status]').textContent
          const reason = { timeout: /超时|timed out/, failed: /无法读取|history unavailable/, older: /分页|page unavailable/ }
          assert.match(text, reason[mode] || /轨迹已变化|Conversation changed/)
        }
      } finally { env.cleanup() }
    }
  })

  it('waits for pending positions on official handoff and does not duplicate the prompt section', async () => {
    const { env, svc, hydrate, full } = fixture()
    try {
      let finish
      svc.getCascadeTrajectory = () => new Promise(resolve => { finish = resolve })
      svc.sendUserCascadeMessage = async payload => payload
      hydrate()
      const sending = svc.sendUserCascadeMessage({ cascadeId:'convA', items:[{chunk:{case:'text', value:'continue'}}] })
      finish(full)
      const response = await sending
      const sections = response.cascadeConfig.plannerConfig.promptSectionCustomizationConfig.appendPromptSections
      assert.equal(sections.length, 1)
      assert.match(sections[0].content, /old answer[\s\S]*middle answer[\s\S]*latest answer/)
      assert.doesNotMatch(sections[0].content, /private path|private trace|wrong branch|future/)
    } finally { env.cleanup() }
  })

  it('ignores late responses after navigation and never guesses from a partial or foreign trajectory', async () => {
    for (const mode of ['navigate','partial','foreign','failed']) {
      const { env, svc, full, hydrate } = fixture()
      try {
        svc.getCascadeTrajectory = async () => {
          if (mode === 'failed') throw Error('unavailable')
          if (mode === 'partial') full.trajectory.steps = full.trajectory.steps.slice(-2)
          if (mode === 'foreign') full.trajectory.trajectoryId = 'foreign'
          return full
        }
        hydrate()
        if (mode === 'navigate') env.location.pathname = '/c/convB'
        await new Promise(r => setImmediate(r))
        assert.equal(env.projected().length, 0)
      } finally { env.cleanup() }
    }
  })
})

it('uses timestamp brackets for an odd legacy offset and validates off-page predecessors', async () => {
  const env = createHarness()
  try {
    const steps = ['userInput', 'plannerResponse', 'userInput', 'plannerResponse'].map((kind, i) => ({
      metadata: { createdAt: { seconds: 10 + i }, executionId: `e${i}` },
      step: { case: kind, value: { userResponse: `Q${i}`, response: `A${i}` } },
    }))
    const base = { conversationId:'convA', fullyIdle:true, trajectorySlice:{ trajectoryId:'t', stepsSlice:{startIndex:2},
      totalStepsLength:4, stepsInSlice:steps.slice(2) } }
    env.pair.trueState.getState = () => ({agentState:base})
    env.composer.__reactFiber$test.memoizedProps.value.getCascadeTrajectory = async () => ({trajectory:{trajectoryId:'t',steps}})
    env.sandbox.__agySupplierHost.hydrateHistory('convA', [
      {id:'old', prompt:'legacy', answer:'answer', at:11500, nativeCountAtSend:3},
      {id:'new', prompt:'anchored', answer:'answer', at:11600, nativeStep:2, predecessor:'e1'},
      {id:'stale', prompt:'invalid', at:11700, nativeStep:2, predecessor:'reverted'},
      {id:'unknown', prompt:'ambiguous', nativeCountAtSend:3},
    ])
    await new Promise(r => setImmediate(r))
    assert.deepEqual(Array.from(env.projected().filter(s => s.step.case === 'userInput'), s => s.step.value.userResponse), ['legacy','anchored','Q2'])
  } finally { env.cleanup() }
})
