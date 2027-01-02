import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { loadHealthStore, pickFallbackModel } from '../health.mjs'
import { createSupplierInjector } from '../injector.mjs'
import { buildMixPolicyMessage } from '../mix_settings.mjs'
import { loadCatalog, probeModel, publicCatalog } from '../provider.mjs'
import {
  discoverStdioAdapters,
  formatResolvedAdapterTurnLabel,
  loadAdapterSessionStore,
  planAdapterTurn,
  streamStdioAdapterChat,
} from '../stdio_adapter.mjs'

const MOCK_ADAPTER_SRC = `
import fs from 'node:fs'

let buf = ''
let started = false
let abortTimer = null
let logFile = ''

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n')
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buf += chunk
  const lines = buf.split(/\\r?\\n/)
  buf = lines.pop() ?? ''
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    const msg = JSON.parse(line)
    if (!started) {
      started = true
      logFile = process.env.MOCK_STDIO_ADAPTER_LOG || ''
      if (logFile) fs.appendFileSync(logFile, JSON.stringify(msg) + '\\n')
      if (msg.action === 'probe') {
        if (String(msg.model || '').startsWith('acc3/')) {
          emit({ ok: false, latencyMs: 12, error: 'Plus-3 处于限流冷却中' })
        } else {
          emit({ ok: true, latencyMs: 15, summary: 'Auto -> Plus-2 (5h 90% / 7d 85%)' })
        }
        process.exit(0)
        return
      }
      if (String(msg.prompt || '').includes('TRIGGER_ABORT')) {
        emit({ type: 'init', model: 'acc2/gpt-6.3-astra', accountId: 'acc2', accountLabel: 'Plus-2', baseModel: 'gpt-6.3-astra', requestedAccount: 'auto' })
        emit({ type: 'phase', phase: 'thinking' })
        abortTimer = setTimeout(() => {
          emit({ type: 'done', text: 'never', accountId: 'acc2', accountLabel: 'Plus-2', model: 'gpt-6.3-astra', requestedAccount: 'auto', sessionId: 'acc2:thread_abort' })
          process.exit(0)
        }, 10000)
        return
      }
      if (msg.sessionId && String(msg.prompt || '').includes('STALE_THREAD')) {
        emit({ type: 'error', code: 'adapter-exec-failed', hadSideEffects: false, message: '[acc2] thread not found: ' + msg.sessionId })
        process.exit(1)
        return
      }
      const reqAcc = String(msg.model || 'auto/gpt-6.3-astra').split('/')[0]
      const baseModel = String(msg.model || 'auto/gpt-6.3-astra').split('/')[1] || 'gpt-6.3-astra'
      const chosenAcc = reqAcc === 'auto' ? 'acc2' : reqAcc
      const labelMap = { acc1: 'Plus-1 (主号)', acc2: 'Plus-2', acc3: 'Plus-3' }
      const chosenLabel = labelMap[chosenAcc] || chosenAcc
      const sid = msg.sessionId || (chosenAcc + ':thread_' + chosenAcc + '_001')
      emit({ type: 'init', model: chosenAcc + '/' + baseModel, accountId: chosenAcc, accountLabel: chosenLabel, baseModel, requestedAccount: reqAcc })
      emit({ type: 'heartbeat', phase: 'thinking', elapsedMs: 12000, accountId: chosenAcc, accountLabel: chosenLabel })
      emit({ type: 'thinking', text: 'analyz', streaming: true })
      emit({ type: 'thinking', text: 'ing request', streaming: true })
      emit({ type: 'tool_start', id: 't1', name: 'apply_patch', path: 'src/demo.js' })
      emit({ type: 'tool_end', id: 't1', name: 'apply_patch', path: 'src/demo.js', ok: true, added: 3, removed: 1 })
      const p1 = 'Reply[' + chosenAcc + ']'
      const p2 = '[' + (msg.sessionId ? 'resumed' : 'fresh') + ']: ' + String(msg.prompt || '').slice(0, 120)
      emit({ type: 'delta', text: p1, streaming: true })
      emit({ type: 'delta', text: p2, streaming: true })
      emit({ type: 'done', text: p1 + p2, accountId: chosenAcc, accountLabel: chosenLabel, model: baseModel, requestedAccount: reqAcc, routingMode: msg.sessionId ? 'resume-pinned' : (reqAcc === 'auto' ? 'auto' : 'explicit'), transport: 'app-server', sessionId: sid })
      process.exit(0)
      return
    }
    if (msg.type === 'abort') {
      if (abortTimer) clearTimeout(abortTimer)
      if (logFile) fs.appendFileSync(logFile, JSON.stringify({ gracefulAbort: true }) + '\\n')
      emit({ type: 'error', code: 'ABORT_ERR', message: '用户停止生成' })
      process.exit(0)
    }
  }
})
`

function makeWsFrame(str) {
  const payload = Buffer.from(str, 'utf8')
  const len = payload.length
  let header
  if (len < 126) header = Buffer.from([0x81, len])
  else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x81; header[1] = 126; header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

function attachWs(socket, onMessage) {
  let buf = Buffer.alloc(0)
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk])
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f
      const masked = (buf[1] & 0x80) !== 0
      let len = buf[1] & 0x7f
      let offset = 2
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); offset = 4 }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); offset = 10 }
      const maskLen = masked ? 4 : 0
      if (buf.length < offset + maskLen + len) return
      let data = buf.subarray(offset + maskLen, offset + maskLen + len)
      if (masked) {
        const mask = buf.subarray(offset, offset + 4)
        const out = Buffer.alloc(len)
        for (let i = 0; i < len; i++) out[i] = data[i] ^ mask[i % 4]
        data = out
      }
      buf = buf.subarray(offset + maskLen + len)
      if (opcode === 8) { socket.end(); return }
      if (opcode === 1) onMessage(data.toString('utf8'))
    }
  })
  return { send: obj => { if (!socket.destroyed) socket.write(makeWsFrame(JSON.stringify(obj))) } }
}

describe('stdio_adapter.mjs universal companion adapter protocol', () => {
  let tmpDir = ''
  let pluginsRoot = ''
  let manifestPath = ''
  let sessionStorePath = ''
  let logFile = ''

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-stdio-adapter-test-'))
    pluginsRoot = path.join(tmpDir, 'plugins')
    const pluginDir = path.join(pluginsRoot, 'demo-pool-plugin')
    const scriptsDir = path.join(pluginDir, 'scripts')
    fs.mkdirSync(scriptsDir, { recursive: true })
    const entryPath = path.join(scriptsDir, 'mock-adapter.mjs')
    fs.writeFileSync(entryPath, MOCK_ADAPTER_SRC, 'utf8')

    const extCfgPath = path.join(tmpDir, 'pool-config.json')
    fs.writeFileSync(extCfgPath, JSON.stringify({
      schemaVersion: 1,
      accounts: [
        { id: 'acc1', label: 'Plus-1 (主号)', enabled: true, priority: 1 },
        { id: 'acc2', label: 'Plus-2', enabled: true, priority: 2 },
        { id: 'acc3', label: 'Plus-3', enabled: true, priority: 3 },
      ],
    }, null, 2))

    manifestPath = path.join(pluginDir, 'supplier-adapter.json')
    fs.writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1,
      id: 'demo-pool',
      name: 'Demo Pool (3号池)',
      shortTitle: 'Demo',
      icon: 'openai',
      entry: 'scripts/mock-adapter.mjs',
      runtime: 'node',
      sessionMode: 'resume',
      excludeFromAutoMix: true,
      configPath: extCfgPath,
      defaultModels: ['gpt-6.3-astra', 'gpt-6.2-sol'],
      variantSelector: {
        enabled: true,
        autoId: 'auto',
        autoLabel: '自动',
        autoDisplayName: 'Auto (智能选号)',
        quotaGlobalKey: '__ptmodDemoPoolState',
      },
    }, null, 2))

    // Malicious path-traversal manifest must be rejected
    const badPluginDir = path.join(pluginsRoot, 'bad-escape-plugin')
    fs.mkdirSync(badPluginDir, { recursive: true })
    fs.writeFileSync(path.join(badPluginDir, 'supplier-adapter.json'), JSON.stringify({
      schemaVersion: 1,
      id: 'bad-escape',
      name: 'Escape',
      entry: '../demo-pool-plugin/scripts/mock-adapter.mjs',
      defaultModels: ['evil'],
    }))

    sessionStorePath = path.join(tmpDir, 'adapter-sessions.json')
    logFile = path.join(tmpDir, 'adapter-calls.jsonl')
    process.env.MOCK_STDIO_ADAPTER_LOG = logFile
  })

  after(() => {
    delete process.env.MOCK_STDIO_ADAPTER_LOG
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('discovers valid supplier-adapter.json manifests, blocks path escapes, and excludes CLI adapters from auto-mix & HTTP fallback', () => {
    const local = path.join(tmpDir, 'local-cfg.json')
    const shared = path.join(tmpDir, 'shared-cfg.json')
    fs.writeFileSync(shared, JSON.stringify({
      providers: [{ id: 'og', name: 'MockRelay', protocol: 'openai', baseUrl: 'https://api.example/v1', apiKey: 'k', models: ['deepseek-v4.1-flash'] }],
    }))
    fs.writeFileSync(local, JSON.stringify({}))

    const catalog = loadCatalog({
      localStore: local,
      sharedStore: shared,
      includeStdioAdapters: true,
      adapterPluginDirs: [pluginsRoot],
    })
    assert.equal(catalog.length, 2)
    assert.equal(catalog.some(p => p.id === 'bad-escape'), false, 'path-traversal entry must be rejected')

    const dp = catalog.find(p => p.id === 'demo-pool')
    assert.ok(dp)
    assert.equal(dp.protocol, 'stdio-adapter')
    assert.equal(dp.ui.icon, 'openai')
    assert.equal(dp.ui.variantSelector.enabled, true)
    assert.deepEqual(dp.models, [
      'auto/gpt-6.3-astra', 'acc1/gpt-6.3-astra', 'acc2/gpt-6.3-astra', 'acc3/gpt-6.3-astra',
      'auto/gpt-6.2-sol', 'acc1/gpt-6.2-sol', 'acc2/gpt-6.2-sol', 'acc3/gpt-6.2-sol',
    ])

    const pub = publicCatalog(catalog).find(p => p.id === 'demo-pool')
    assert.equal(pub.ui.shortTitle, 'Demo')
    assert.equal(pub.models[0].ref, 'demo-pool::auto/gpt-6.3-astra')
    assert.equal(pub.models[0].displayName, 'Auto (智能选号) · gpt-6.3-astra')

    const mixMsg = buildMixPolicyMessage({ blindReviewMix: true, swarmMix: true }, catalog)
    assert.equal(mixMsg.includes('demo-pool'), false)
    assert.ok(mixMsg.includes('deepseek-v4.1-flash'))

    const fb = pickFallbackModel('og::deepseek-v4.1-flash', catalog, { storePath: path.join(tmpDir, 'h-fb.json') })
    assert.equal(fb, null)

    // Supports per-adapter disable in local config
    fs.writeFileSync(local, JSON.stringify({ adapters: { 'demo-pool': { enabled: false } } }))
    const disabled = loadCatalog({
      localStore: local,
      sharedStore: shared,
      includeStdioAdapters: true,
      adapterPluginDirs: [pluginsRoot],
    })
    assert.equal(disabled.some(p => p.id === 'demo-pool'), false)
  })

  it('probes stdio-adapter models via zero-quota probe and persists summary in health store', async () => {
    const [provider] = discoverStdioAdapters({ pluginDirs: [pluginsRoot] })
    const healthStore = path.join(tmpDir, 'probe-health.json')
    const okRes = await probeModel('demo-pool::auto/gpt-6.3-astra', { providers: [provider], healthStore })
    assert.equal(okRes.ok, true)
    assert.match(okRes.summary, /Plus-2/)
    assert.match(loadHealthStore(healthStore)['demo-pool::auto/gpt-6.3-astra']?.summary || '', /Plus-2/)

    const badRes = await probeModel('demo-pool::acc3/gpt-6.3-astra', { providers: [provider], healthStore })
    assert.equal(badRes.ok, false)
    assert.match(badRes.error, /冷却/)
  })

  it('streams token-by-token deltas/reasoning without false separators, resumes sessions, resets on variant switch, recovers stale threads, and aborts cleanly', async () => {
    const [provider] = discoverStdioAdapters({ pluginDirs: [pluginsRoot] })
    const convId = 'conv-adapter-multi'
    const events = []

    const r1 = await streamStdioAdapterChat({
      provider,
      model: 'auto/gpt-6.3-astra',
      messages: [{ role: 'user', content: 'Hello first turn' }],
      toolsMode: 'web_readonly',
      cwd: tmpDir,
      convId,
      sessionStorePath,
      onHeartbeat: s => events.push({ kind: 'hb', s }),
      onReasoning: t => events.push({ kind: 'r', t }),
      onToolEvent: ev => events.push({ kind: 'tool', ev }),
      onDelta: d => events.push({ kind: 'd', d }),
    })
    assert.equal(r1.variantId, 'acc2')
    assert.equal(r1.resolvedLabel, 'Demo Plus-2 · gpt-6.3-astra (Auto)')
    assert.equal(r1.sessionId, 'acc2:thread_acc2_001')
    assert.equal(r1.text, 'Reply[acc2][fresh]: Hello first turn')
    assert.equal(r1.reasoning, 'analyzing request')
    assert.equal(events.filter(e => e.kind === 'd').length, 2)
    assert.ok(events.some(e => e.kind === 'tool' && e.ev.name === 'apply_patch' && e.ev.status === 'ok' && e.ev.summary.includes('+3 -1')))

    // Turn 2: direct follow-up -> resumes pinned sessionId
    const msgsTurn2 = [
      { role: 'user', content: 'Hello first turn' },
      { role: 'assistant', content: r1.text },
      { role: 'user', content: 'Second turn follow-up' },
    ]
    const plan2 = planAdapterTurn({ adapterId: 'demo-pool', convId, requestedVariant: 'auto', toolsMode: 'web_readonly', cwd: tmpDir, messages: msgsTurn2, sessionStorePath })
    assert.equal(plan2.mode, 'resume')
    assert.equal(plan2.sessionId, 'acc2:thread_acc2_001')
    assert.equal(plan2.prompt, 'Second turn follow-up')

    const r2 = await streamStdioAdapterChat({
      provider,
      model: 'auto/gpt-6.3-astra',
      messages: msgsTurn2,
      toolsMode: 'web_readonly',
      cwd: tmpDir,
      convId,
      sessionStorePath,
    })
    assert.match(r2.text, /\[resumed\]/)

    // Turn 3 with interleaved native turn -> resumes with delta context prepended
    const msgsTurn3 = [
      ...msgsTurn2,
      { role: 'assistant', content: r2.text },
      { role: 'user', content: 'Native side question' },
      { role: 'assistant', content: 'Native answered X' },
      { role: 'user', content: 'Back to adapter now' },
    ]
    const plan3 = planAdapterTurn({ adapterId: 'demo-pool', convId, requestedVariant: 'auto', toolsMode: 'web_readonly', cwd: tmpDir, messages: msgsTurn3, sessionStorePath })
    assert.equal(plan3.mode, 'resume')
    assert.match(plan3.prompt, /Native answered X/)

    // Switching explicitly to acc1 -> starts fresh thread with full context
    const planSwitch = planAdapterTurn({ adapterId: 'demo-pool', convId, requestedVariant: 'acc1', toolsMode: 'web_readonly', cwd: tmpDir, messages: msgsTurn3, sessionStorePath })
    assert.equal(planSwitch.mode, 'fresh')
    assert.equal(planSwitch.sessionId, '')
    assert.match(planSwitch.prompt, /Hello first turn/)

    // Stale thread failure on resume -> auto-retries fresh with full context
    const rRetry = await streamStdioAdapterChat({
      provider,
      model: 'auto/gpt-6.3-astra',
      messages: [
        ...msgsTurn2,
        { role: 'assistant', content: r2.text },
        { role: 'user', content: 'STALE_THREAD please recover' },
      ],
      toolsMode: 'web_readonly',
      cwd: tmpDir,
      convId,
      sessionStorePath,
    })
    assert.match(rRetry.text, /\[fresh\]/)
    assert.ok(loadAdapterSessionStore(sessionStorePath)[`demo-pool::${convId}`]?.sessionId)

    // Graceful abort over stdin (Windows-safe)
    const ac = new AbortController()
    setTimeout(() => ac.abort(new Error('用户停止生成')), 120)
    await assert.rejects(
      streamStdioAdapterChat({
        provider,
        model: 'auto/gpt-6.3-astra',
        messages: [{ role: 'user', content: 'TRIGGER_ABORT' }],
        toolsMode: 'off',
        convId: 'conv-abort',
        signal: ac.signal,
        sessionStorePath,
      }),
      err => err?.name === 'AbortError' || err?.code === 'ABORT_ERR',
    )
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.ok(fs.readFileSync(logFile, 'utf8').includes('"gracefulAbort":true'))
  })

  it('routes stdio-adapter requests end-to-end in injector.mjs and forwards resolved variant label on complete', async () => {
    const [provider] = discoverStdioAdapters({ pluginDirs: [pluginsRoot] })
    const cdpTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cdp-adapter-'))
    const evalLog = []
    let wsClient = null
    let cdpPort = 0

    const cdpServer = http.createServer((req, res) => {
      if (req.url === '/json/list') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([{
          id: 'p-adapter',
          type: 'page',
          title: 'Antigravity',
          url: 'https://127.0.0.1:443/c/convE2E',
          webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/page/p-adapter`,
        }]))
        return
      }
      res.writeHead(404); res.end()
    })
    cdpServer.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key']
      const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
      wsClient = attachWs(socket, raw => {
        const msg = JSON.parse(raw)
        if (msg.method === 'Runtime.evaluate') {
          const expr = msg.params.expression
          if (expr.includes('__agySupplier?.localeSetting')) {
            const pkgVer = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
            wsClient.send({ id: msg.id, result: { result: { value: pkgVer } } })
            return
          }
          evalLog.push(expr)
          wsClient.send({ id: msg.id, result: { result: { value: 1 } } })
          return
        }
        wsClient.send({ id: msg.id, result: {} })
      })
    })
    await new Promise(resolve => cdpServer.listen(0, '127.0.0.1', resolve))
    cdpPort = cdpServer.address().port
    const portFile = path.join(cdpTmp, 'DevToolsActivePort')
    fs.writeFileSync(portFile, `${cdpPort}\n/devtools/browser/test\n`)

    const injector = createSupplierInjector({
      getCatalog: () => [provider],
      log: () => {},
      flushIntervalMs: 10,
      portFile,
      mixStore: path.join(cdpTmp, 'mix.json'),
      activeWorkspaceStore: path.join(cdpTmp, 'active-workspace.json'),
      hostConfigPath: path.join(cdpTmp, 'host-config.json'),
      healthStore: path.join(cdpTmp, 'health.json'),
      historyDir: path.join(cdpTmp, 'history'),
      uiStatePath: path.join(cdpTmp, 'ui.json'),
      adapterSessionStore: path.join(cdpTmp, 'adapter-sessions.json'),
    })

    for (let i = 0; i < 40 && !wsClient; i++) await new Promise(r => setTimeout(r, 25))
    assert.ok(wsClient)

    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete',
          requestId: 'req_ad_1',
          conversationId: 'convE2E',
          ref: 'demo-pool::auto/gpt-6.3-astra',
          reasoning: 'high',
          toolsMode: 'web_readonly',
          cwd: tmpDir,
          messages: [{ role: 'user', content: 'Inspect demo file' }],
        }),
      },
    })

    for (let i = 0; i < 120 && !evalLog.some(e => e.includes('__agySupplierHost?.complete')); i++) {
      await new Promise(r => setTimeout(r, 25))
    }

    const completeCall = evalLog.find(e => e.includes('__agySupplierHost?.complete'))
    assert.ok(completeCall, 'Expected complete evaluation')
    assert.ok(completeCall.includes(formatResolvedAdapterTurnLabel({ providerShortTitle: 'Demo', variantId: 'acc2', variantLabel: 'Plus-2', baseModel: 'gpt-6.3-astra', requestedVariant: 'auto', autoId: 'auto' })))
    assert.ok(evalLog.some(e => e.includes('__agySupplierHost?.toolEvent') && e.includes('apply_patch')))
    assert.ok(evalLog.some(e => e.includes('__agySupplierHost?.reasoning') && e.includes('analyzing request')))

    injector.stop()
    await new Promise(r => setTimeout(r, 60))
    await new Promise(resolve => cdpServer.close(resolve))
    fs.rmSync(cdpTmp, { recursive: true, force: true })
  })
})
