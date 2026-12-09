import { readFileSync, realpathSync, watch } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { listAgentSessions } from './agent.mjs'
import { loadHealthStore, resetHealth } from './health.mjs'
import { createSupplierInjector } from './injector.mjs'
import { saveMixConfig } from './mix_settings.mjs'
import { loadCatalog, probeModel, publicCatalog } from './provider.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
const CORE_FILES = /^(?:main\.mjs|injector\.mjs|provider\.mjs|mix_settings\.mjs|health\.mjs|web_tools\.mjs|agent\.mjs|agent_tools\.mjs|runtime\.js|package\.json)$/i
const isMain = (() => {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) }
  catch { return false }
})()

export function parseWorkspaceUri(uriOrPath) {
  const raw = String(uriOrPath || '').trim()
  if (!raw) return ''
  if (/^file:\/\//i.test(raw)) {
    try { return fileURLToPath(raw) } catch { return '' }
  }
  return raw
}

export const SIDE_PANEL_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>供应商模型控制台</title><script src="/preload.js"></script><style>
*{box-sizing:border-box}body{margin:0;padding:14px;background:var(--background,#141414);color:var(--foreground,#eaeaea);font:12px/1.5 "Google Sans Flex",system-ui,"Microsoft YaHei UI",sans-serif}
.card{border:1px solid var(--border,rgba(128,128,128,.24));border-radius:12px;padding:12px;margin-bottom:10px;background:var(--card,rgba(255,255,255,.03))}
.head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px}
h1,h2{font-size:13px;margin:0;font-weight:600}.muted{color:var(--muted-foreground,#8d8d8d);font-size:11px}
.row{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:5px 0;border-bottom:1px solid var(--border,rgba(128,128,128,.12))}.row:last-child{border:0}
.dot{width:7px;height:7px;border-radius:50%;display:inline-block;background:#8d8d8d;margin-right:6px;flex:none}.dot.ok{background:#22c55e}.dot.bad{background:#ef4444}.dot.warn{background:#f59e0b}
code{font:11px ui-monospace,Consolas,monospace;color:var(--foreground,#eee);word-break:break-all}
.err{color:#ef4444;margin-top:6px;white-space:pre-wrap;word-break:break-word;font-size:11px}
.btn{appearance:none;border:1px solid var(--border,rgba(128,128,128,.3));background:var(--secondary,rgba(128,128,128,.12));color:var(--foreground,#eaeaea);border-radius:6px;padding:3px 8px;font-size:11px;cursor:pointer}
.btn:hover{background:var(--secondary,rgba(128,128,128,.22))}.btn[disabled]{opacity:.55;cursor:default}.btn.active{border-color:#22c55e;color:#22c55e}
.btns{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.switch{appearance:none;border:0;background:transparent;color:inherit;width:100%;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:5px 2px;cursor:pointer;text-align:left}
.pill{position:relative;width:28px;height:16px;border-radius:999px;background:var(--secondary,rgba(128,128,128,.35));flex:none;transition:background .15s}
.pill::after{content:'';position:absolute;top:2px;left:2px;width:12px;height:12px;border-radius:50%;background:#fff;transition:transform .15s}
.switch[aria-checked="true"] .pill{background:#22c55e}.switch[aria-checked="true"] .pill::after{transform:translateX(12px)}
.tools-seg{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 2px 2px}
.prov-title{font-size:11px;font-weight:600;color:var(--muted-foreground,#999);margin:8px 0 3px}
.model-row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 0;border-bottom:1px solid var(--border,rgba(128,128,128,.1))}.model-row:last-child{border:0}
.model-name{display:flex;align-items:center;min-width:0;flex:1}.model-name span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.badge{font-size:10px;color:var(--muted-foreground,#8d8d8d);white-space:nowrap}
</style></head><body>
<div class="card"><div class="head"><h1>供应商模型控制台</h1><span id="ver" class="muted"></span></div><div id="statusMain" class="muted">读取状态中…</div><div id="mixBox" style="margin-top:8px;border-top:1px solid var(--border,rgba(128,128,128,.16));padding-top:6px"></div></div>
<div class="card"><div class="head"><h2>模型健康与测速</h2><div class="btns"><button id="probeAll" type="button" class="btn">全部测速</button><button id="resetHealth" type="button" class="btn">清除冷却</button></div></div><div id="probeNote" class="muted"></div><div id="healthList"></div></div>
<div class="card"><div class="head"><h2>近期子 Agent 会话</h2></div><div id="sessionList" class="muted">暂无会话</div></div>
<script>
const token = new URLSearchParams(location.search).get('token') || ''
let probing = false
async function postApi(path, body) {
  const headers = { 'content-type': 'application/json' }
  if (token) headers['x-sidecar-token'] = token
  const res = await fetch(path, { method: 'POST', headers, body: JSON.stringify(body || {}) })
  if (!res.ok) throw new Error('HTTP ' + res.status)
  return res.json()
}
function el(tag, cls, text) {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text !== undefined) node.textContent = String(text)
  return node
}
function makeRow(label, value, dotCls) {
  const row = el('div', 'row')
  const left = el('span')
  if (dotCls) left.appendChild(el('span', 'dot ' + dotCls))
  left.appendChild(document.createTextNode(label))
  row.append(left, el('code', '', value ?? ''))
  return row
}
function makeSwitch(key, title, note, checked) {
  const btn = el('button', 'switch')
  btn.type = 'button'
  btn.setAttribute('role', 'switch')
  btn.setAttribute('aria-checked', checked ? 'true' : 'false')
  const info = el('span')
  info.append(el('div', '', title), el('div', 'muted', note))
  btn.append(info, el('span', 'pill'))
  btn.addEventListener('click', async () => {
    btn.disabled = true
    try { await postApi('/api/mix', { [key]: !checked }); await tick() }
    catch (e) { document.getElementById('probeNote').textContent = '开关更新失败：' + e.message }
    finally { btn.disabled = false }
  })
  return btn
}
function makeToolsRow(currentMode) {
  const wrap = el('div', 'tools-seg')
  const left = el('div')
  left.append(el('div', '', '直连工具能力'), el('div', 'muted', '聊天框选第三方模型时生效'))
  const btns = el('div', 'btns')
  const modes = [
    ['off', '关闭'],
    ['web_readonly', '联网+只读'],
    ['full', '联网+读写'],
  ]
  for (const [val, label] of modes) {
    const b = el('button', 'btn' + (currentMode === val ? ' active' : ''), label)
    b.type = 'button'
    b.addEventListener('click', async () => {
      b.disabled = true
      try { await postApi('/api/mix', { chatToolsMode: val }); await tick() }
      catch (e) { document.getElementById('probeNote').textContent = '更新失败：' + e.message }
      finally { b.disabled = false }
    })
    btns.appendChild(b)
  }
  wrap.append(left, btns)
  return wrap
}
function renderHealth(d) {
  const box = document.getElementById('healthList')
  const health = d.health || {}
  const now = Date.now()
  const nodes = []
  for (const p of (d.catalog || [])) {
    nodes.push(el('div', 'prov-title', p.name + ' [' + p.protocol + ']'))
    for (const m of (p.models || [])) {
      const ref = p.id + '::' + m
      const h = health[ref]
      const cooling = h?.cooldownUntil > now
      const dotCls = cooling ? 'warn' : (h?.status === 'ok' ? 'ok' : (h?.status === 'error' ? 'bad' : ''))
      const statusText = cooling
        ? ('冷却 ' + Math.max(1, Math.ceil((h.cooldownUntil - now) / 60000)) + 'm')
        : (h?.ewmaMs ? (h.ewmaMs + 'ms') : (h?.status === 'error' ? '失败' : '未测'))
      const row = el('div', 'model-row')
      const nameWrap = el('div', 'model-name')
      nameWrap.append(el('span', 'dot ' + (dotCls || '')), el('span', '', m))
      if (h?.lastError) row.title = h.lastError
      const right = el('div', 'btns')
      right.appendChild(el('span', 'badge', statusText))
      const pBtn = el('button', 'btn', '测速')
      pBtn.type = 'button'
      pBtn.addEventListener('click', async () => {
        pBtn.disabled = true
        pBtn.textContent = '测速中'
        try { await postApi('/api/probe', { ref }); await tick() }
        catch (e) { document.getElementById('probeNote').textContent = '测速失败：' + e.message }
        finally { pBtn.disabled = false; pBtn.textContent = '测速' }
      })
      right.appendChild(pBtn)
      row.append(nameWrap, right)
      nodes.push(row)
    }
  }
  box.replaceChildren(...(nodes.length ? nodes : [el('div', 'muted', '未加载到供应商模型')]))
}
function renderSessions(d) {
  const box = document.getElementById('sessionList')
  const list = d.sessions || []
  if (!list.length) { box.replaceChildren(el('div', 'muted', '暂无第三方子 Agent 会话')); return }
  const nodes = list.slice(0, 6).map(s => {
    const dotCls = s.status === 'completed' ? 'ok' : (s.status === 'error' ? 'bad' : 'warn')
    const desc = (s.status || '') + ' · ' + (s.toolCalls || 0) + '步 · 改' + ((s.filesModified || []).length) + '文件'
    return makeRow(s.ref || s.sessionId, desc, dotCls)
  })
  box.replaceChildren(...nodes)
}
async function tick() {
  try {
    const d = await (await fetch('/api/status', { cache: 'no-store' })).json()
    document.getElementById('ver').textContent = 'v' + (d.version || '')
    const ok = d.cdpState === 'ok'
    const mainNodes = [
      makeRow('调试端口', d.cdpState || 'unknown', ok ? 'ok' : 'bad'),
      makeRow('已注入页面', d.installedPages ?? 0),
      makeRow('当前工作区', d.activeWorkspace || '未打开文件夹（仅联网）'),
      makeRow('供应商 / 模型', (d.providers?.length ?? 0) + ' / ' + (d.models ?? 0)),
      makeRow('最近直连调用', d.lastRequest ? (d.lastRequest.status + ' · ' + (d.lastRequest.ms || 0) + 'ms' + (d.lastRequest.ref ? ' (' + d.lastRequest.ref + ')' : '')) : '尚未调用'),
    ]
    if (d.lastRequest?.error) mainNodes.push(el('div', 'err', '最近请求错误：' + d.lastRequest.error))
    if (d.lastError) mainNodes.push(el('div', 'err', String(d.lastError)))
    document.getElementById('statusMain').replaceChildren(...mainNodes)

    const mix = d.mixConfig || {}
    const mixNodes = [
      makeSwitch('blindReviewMix', '多模型并发盲评混合第三方', '主力模型自主择机调用 supplier_parallel', Boolean(mix.blindReviewMix)),
      makeSwitch('swarmMix', '蜂群模式混合启用第三方', '蜂群/多智能体自主混合分工', Boolean(mix.swarmMix)),
      makeToolsRow(mix.chatToolsMode || 'web_readonly'),
    ]
    const shortRef = r => String(r || '').split('::').slice(1).join('::') || String(r || '')
    if (Array.isArray(mix.blindReviewPreferred) && mix.blindReviewPreferred.length) {
      mixNodes.push(el('div', 'muted', '盲评优先: ' + mix.blindReviewPreferred.map(shortRef).join(' → ')))
    }
    if (Array.isArray(mix.swarmPreferred) && mix.swarmPreferred.length) {
      mixNodes.push(el('div', 'muted', '蜂群优先: ' + mix.swarmPreferred.map(shortRef).join(' → ')))
    }
    if (Array.isArray(mix.excludeFromAutoMix) && mix.excludeFromAutoMix.length) {
      mixNodes.push(el('div', 'muted', '仅手选: ' + mix.excludeFromAutoMix.map(shortRef).join(', ')))
    }
    document.getElementById('mixBox').replaceChildren(...mixNodes)
    renderHealth(d)
    renderSessions(d)
  } catch (e) {
    document.getElementById('statusMain').textContent = '状态读取失败：' + (e?.message || e)
  }
}
document.getElementById('probeAll').addEventListener('click', async () => {
  if (probing) return
  probing = true
  const btn = document.getElementById('probeAll')
  const note = document.getElementById('probeNote')
  btn.disabled = true
  note.textContent = '正在并发探测所有可用模型…'
  try {
    const res = await postApi('/api/probe', {})
    const okN = (res.results || []).filter(r => r.ok).length
    note.textContent = '测速完成：' + okN + '/' + (res.results || []).length + ' 可用'
    await tick()
  } catch (e) {
    note.textContent = '测速失败：' + e.message
  } finally {
    probing = false
    btn.disabled = false
  }
})
document.getElementById('resetHealth').addEventListener('click', async () => {
  await postApi('/api/health/reset', {})
  document.getElementById('probeNote').textContent = '已清除全部冷却与健康缓存'
  await tick()
})
if (window.sidecar?.onWorkspaceChange) {
  window.sidecar.onWorkspaceChange(uris => {
    void postApi('/api/workspace', { workspaceUris: uris }).catch(() => {})
  })
}
tick()
setInterval(tick, 3000)
</script></body></html>`

async function probeAllCatalog(providers) {
  const targets = publicCatalog(providers).flatMap(p => p.models.map(m => m.ref))
  const results = new Array(targets.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(4, Math.max(1, targets.length)) }, async () => {
    while (cursor < targets.length) {
      const idx = cursor++
      results[idx] = await probeModel(targets[idx], { providers })
    }
  })
  await Promise.all(workers)
  return results
}

if (isMain) {
  const injector = createSupplierInjector()
  console.log('[agy-supplier] sidecar started')

  const status = () => {
    const providers = loadCatalog()
    const pub = publicCatalog(providers)
    return {
      version: VERSION,
      plugin: 'agy-supplier-models',
      ...injector.status(),
      health: loadHealthStore(),
      sessions: listAgentSessions({ limit: 8 }),
      catalog: pub.map(p => ({ id: p.id, name: p.name, protocol: p.protocol, models: p.models.map(m => m.model) })),
    }
  }

  if (process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
    try {
      const { SidecarApp } = await import('sidecar_sdk')
      const app = new SidecarApp()
      app.page('/', () => SIDE_PANEL_HTML)
      app.api('/api/status', status, 'GET')
      app.api('/api/workspace', data => {
        const first = Array.isArray(data?.workspaceUris) ? data.workspaceUris[0] : data?.cwd
        const dir = parseWorkspaceUri(first)
        injector.setWorkspace(dir)
        return { ok: true, activeWorkspace: dir }
      }, 'POST')
      app.api('/api/mix', data => {
        const mixConfig = saveMixConfig({
          ...(typeof data?.blindReviewMix === 'boolean' ? { blindReviewMix: data.blindReviewMix } : {}),
          ...(typeof data?.swarmMix === 'boolean' ? { swarmMix: data.swarmMix } : {}),
          ...(data?.chatToolsMode ? { chatToolsMode: String(data.chatToolsMode) } : {}),
          ...(Array.isArray(data?.blindReviewPreferred) ? { blindReviewPreferred: data.blindReviewPreferred } : {}),
          ...(Array.isArray(data?.swarmPreferred) ? { swarmPreferred: data.swarmPreferred } : {}),
          ...(Array.isArray(data?.excludeFromAutoMix) ? { excludeFromAutoMix: data.excludeFromAutoMix } : {}),
        })
        injector.syncMixConfig()
        return { ok: true, mixConfig }
      }, 'POST')
      app.api('/api/probe', async data => {
        const providers = loadCatalog()
        if (data?.ref) {
          const single = await probeModel(String(data.ref), { providers })
          return { ok: true, results: [single], health: loadHealthStore() }
        }
        const results = await probeAllCatalog(providers)
        return { ok: true, results, health: loadHealthStore() }
      }, 'POST')
      app.api('/api/health/reset', data => {
        const health = resetHealth(String(data?.ref || ''))
        return { ok: true, health }
      }, 'POST')
      app.run()
    } catch (error) {
      console.error('[agy-supplier] sidecar web UI failed:', error?.message || error)
    }
  }

  let reloadTimer = null
  let reloading = false
  try {
    const watcher = watch(here, (_eventType, filename) => {
      if (reloading) return
      if (filename && !CORE_FILES.test(String(filename))) return
      clearTimeout(reloadTimer)
      reloadTimer = setTimeout(() => {
        if (reloading) return
        reloading = true
        console.log('[agy-supplier] files changed; restarting sidecar')
        injector.stop()
        setTimeout(() => process.exit(0), 200)
      }, 300)
    })
    watcher.unref?.()
  } catch {}

  const shutdown = () => {
    injector.stop()
    setTimeout(() => process.exit(0), 100)
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  setInterval(() => {}, 1 << 30)
}
