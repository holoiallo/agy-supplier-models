import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { after, before, describe, it } from 'node:test'
import { appendControlUserMessage, appendFinalProtocolReply, canReuseProtocolHistory, compactProtocolToolOutputs, createSupplierInjector, formatExecutedToolsSummary, hasInlineImageData, isProtocolHistoryEnabled, openLocalLink, parseWorkspacePath, protocolHistoryFitsBudget, readLocalImageDataUrl, resolveLocalLinkTarget, resolveMaxChatToolTurns, targetPage, trimMessagesHysteresis, visibleMessageSig } from '../injector.mjs'
import { compactTurns, loadConversationHistory, loadProtocolHistory, loadUiState, MAX_PERSISTED_TOOLS_PER_TURN, MAX_PROTOCOL_HISTORY_BYTES, saveConversationHistory, saveProtocolHistory, saveUiState } from '../history_store.mjs'
import { SIDE_PANEL_HTML, snapshotCoreFiles } from '../main.mjs'

const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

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
  return {
    send: obj => {
      if (!socket.destroyed) socket.write(makeWsFrame(JSON.stringify(obj)))
    },
  }
}

describe('injector.mjs CDP orchestration and main.mjs Web UI safety', () => {
  let tmpAppData = ''
  let prevAppData
  let provServer
  let provPort = 0
  let cdpServer
  let cdpPort = 0
  let wsClient = null
  let delayDeltaEval = false
  const evalLog = []
  let injector = null
  let openAbortRes = null
  let mixStorePath = ''

  before(async () => {
    tmpAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inj-test-'))
    const agyDir = path.join(tmpAppData, 'Antigravity')
    fs.mkdirSync(agyDir, { recursive: true })
    prevAppData = process.env.APPDATA
    process.env.APPDATA = tmpAppData

    provServer = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}')
        const firstUser = parsed.messages?.find(m => m.role === 'user')
        const text = typeof firstUser?.content === 'string'
          ? firstUser.content
          : (Array.isArray(firstUser?.content) ? firstUser.content.find(p => p.type === 'text')?.text || '' : '')
        if (text === 'echo-prefix') {
          const roles = parsed.messages.filter(m => m.role !== 'system').map(m => `${m.role}:${String(m.content || '').slice(0, 24)}`).join('|')
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write(`data: {"choices":[{"delta":{"content":${JSON.stringify(`SEEN:${roles}`)}}}]}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        if (text === 'vision-ok') {
          const hasImg = Array.isArray(firstUser?.content) && firstUser.content.some(p => p.type === 'image_url')
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write(`data: {"choices":[{"delta":{"content":"vision:${hasImg}"}}]}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        if (text === 'vision-fallback') {
          const hasImg = Array.isArray(firstUser?.content) && firstUser.content.some(p => p.type === 'image_url')
          if (hasImg) {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { message: 'This model does not support image_url vision input' } }))
            return
          }
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write('data: {"choices":[{"delta":{"content":"vision-text-fallback-ok"}}]}\n\n')
          res.end('data: [DONE]\n\n')
          return
        }
        if (text === 'usage-multiturn') {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          if (!parsed.messages.some(m => m.role === 'tool')) {
            res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"usage_tc1","function":{"name":"read_file","arguments":"{\\"path\\":\\"hello.txt\\"}"}}]}}]}\n\n')
            res.write('data: {"usage":{"prompt_tokens":100,"completion_tokens":10,"cache_creation_input_tokens":120,"cache_read_input_tokens":0}}\n\n')
            res.end('data: [DONE]\n\n')
            return
          }
          res.write('data: {"choices":[{"delta":{"content":"Usage turn 2 OK"}}]}\n\n')
          res.write('data: {"usage":{"prompt_tokens":200,"completion_tokens":20,"cache_read_input_tokens":120}}\n\n')
          res.end('data: [DONE]\n\n')
          return
        }
        if (text === 'tools-chat') {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          if (!parsed.messages.some(m => m.role === 'tool')) {
            res.end('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"chat_tc1","function":{"name":"read_file","arguments":"{\\"path\\":\\"hello.txt\\"}"}}]}}]}\n\ndata: [DONE]\n\n')
            return
          }
          const toolContent = parsed.messages.at(-1)?.content || ''
          res.write(`data: {"choices":[{"delta":{"content":"File says: ${toolContent.includes('WORLD_FROM_FILE') ? 'OK' : 'NO'}"}}]}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        if (text === 'tools-limit-wrap') {
          const lastMsg = parsed.messages.at(-1)
          const lastUserText = lastMsg?.role === 'user' ? String(lastMsg.content || '') : ''
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          if (lastUserText.includes('Tool call round limit')) {
            res.write('data: {"choices":[{"delta":{"content":"Wrap-up summary from gathered tool results."}}]}\n\n')
            res.end('data: [DONE]\n\n')
            return
          }
          const turnNum = parsed.messages.filter(m => m.role === 'tool').length + 1
          res.end(`data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"limit_tc_${turnNum}","function":{"name":"read_file","arguments":"{\\"path\\":\\"hello.txt\\"}"}}]}}]}\n\ndata: [DONE]\n\n`)
          return
        }
        if (text === 'unsupported-tools') {
          if (parsed.tools?.length) {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { message: 'This model does not support tool_choice or tools' } }))
            return
          }
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write('data: {"choices":[{"delta":{"content":"Fallback without tools OK"}}]}\n\n')
          res.end('data: [DONE]\n\n')
          return
        }
        if (text === 'empty-drop-once') {
          const lastMsg = parsed.messages.at(-1)
          const lastUserText = lastMsg?.role === 'user' ? String(lastMsg.content || '') : ''
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          if (!lastUserText.includes('The previous stream ended without a response or tool call')) {
            res.write('data: {"choices":[{"delta":{"reasoning_content":"stale think"}}]}\n\n')
            res.end('data: [DONE]\n\n')
            return
          }
          res.write('data: {"choices":[{"delta":{"content":"Recovered after empty drop"}}]}\n\n')
          res.end('data: [DONE]\n\n')
          return
        }
        if (text === 'empty-drop-always') {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write('data: {"choices":[{"delta":{"reasoning_content":"stuck"}}]}\n\n')
          res.end('data: [DONE]\n\n')
          return
        }
        if (text === 'hit-length' || text === 'truncated-tool') {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          const next = parsed.messages.at(-1)?.content || ''
          const continued = next.includes('Continue the answer from where it stopped')
          const choice = continued ? { delta: { content: 'continued";' }, finish_reason: 'stop' }
            : { delta: { content: 'const value = "' }, finish_reason: 'length' }
          if (text === 'truncated-tool') {
            choice.delta.tool_calls = [{ index: 0, id: 'truncated', function: { name: 'read_file', arguments: '{' } }]
          }
          res.write(`data: ${JSON.stringify({ choices: [choice] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        if (text.startsWith('thinking-hit-length')) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          const recovered = text.includes('exhausted the output token limit while thinking')
            || text.includes('hit the max output token limit while thinking')
          const choice = recovered
            ? { delta: { content: `Recovered effort=${parsed.reasoning_effort || ''}` }, finish_reason: 'stop' }
            : { delta: { reasoning_content: 'huge thinking trace...' }, finish_reason: 'length' }
          res.write(`data: ${JSON.stringify({ choices: [choice] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        if (text === 'secret-err') {
          res.writeHead(500)
          res.end(`fail raw=sk-key/with+plus enc=${encodeURIComponent('sk-key/with+plus')}`)
          return
        }
        if (text === 'hang-for-stop') {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write('data: {"choices":[{"delta":{"content":"started"}}]}\n\n')
          openAbortRes = res
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (text === 'req1') {
          res.write('data: {"choices":[{"delta":{"reasoning_content":"r1"}}]}\n\n')
          setTimeout(() => {
            res.write('data: {"choices":[{"delta":{"content":"A1"}}]}\n\n')
            res.end('data: [DONE]\n\n')
          }, 120)
          return
        }
        if (text === 'req2') {
          res.write('data: {"choices":[{"delta":{"content":"B2"}}]}\n\n')
          setTimeout(() => res.end('data: [DONE]\n\n'), 30)
          return
        }
        res.write('data: {"choices":[{"delta":{"content":"T1"}}]}\n\n')
        res.write('data: {"choices":[{"delta":{"content":"T2"}}]}\n\n')
        res.end('data: [DONE]\n\n')
      })
    })
    await new Promise(resolve => provServer.listen(0, '127.0.0.1', resolve))
    provPort = provServer.address().port

    cdpServer = http.createServer((req, res) => {
      if (req.url === '/json/list') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([{
          id: 'page-1',
          type: 'page',
          title: 'Antigravity',
          url: 'https://127.0.0.1:443/c/conv1',
          webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/page/page-1`,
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
          if (expr.includes('__agySupplier?.locale')) {
            wsClient.send({ id: msg.id, result: { result: { value: PKG_VERSION } } })
            return
          }
          if (expr.includes('__agySupplierHost?.delta') && delayDeltaEval) {
            setTimeout(() => {
              evalLog.push({ kind: 'delta', expr })
              wsClient.send({ id: msg.id, result: { result: { value: 1 } } })
            }, 60)
            return
          }
          if (expr.includes('__agySupplierHost?.complete')) evalLog.push({ kind: 'complete', expr })
          else if (expr.includes('__agySupplierHost?.delta')) evalLog.push({ kind: 'delta', expr })
          else if (expr.includes('__agySupplierHost?.reasoning')) evalLog.push({ kind: 'reasoning', expr })
          else if (expr.includes('__agySupplierHost?.toolEvent')) evalLog.push({ kind: 'toolEvent', expr })
          else if (expr.includes('__agySupplierHost?.error')) evalLog.push({ kind: 'error', expr })
          else if (expr.includes('__agySupplierHost?.stopped')) evalLog.push({ kind: 'stopped', expr })
          else if (expr.includes('__agySupplierHost?.hydrateHistory')) evalLog.push({ kind: 'hydrateHistory', expr })
          else if (expr.includes('__agySupplier?.hydrateUiState')) evalLog.push({ kind: 'hydrateUiState', expr })
          wsClient.send({ id: msg.id, result: { result: { value: { ok: true } } } })
          return
        }
        wsClient.send({ id: msg.id, result: {} })
      })
    })
    await new Promise(resolve => cdpServer.listen(0, '127.0.0.1', resolve))
    cdpPort = cdpServer.address().port
    const portFilePath = path.join(agyDir, 'DevToolsActivePort')
    mixStorePath = path.join(tmpAppData, 'mix-settings.json')
    fs.writeFileSync(portFilePath, `${cdpPort}\n/devtools/browser/test\n`)

    const catalog = [{
      id: 'p1', name: 'Mock', protocol: 'openai',
      baseUrl: `http://127.0.0.1:${provPort}/v1`,
      apiKey: 'sk-key/with+plus',
      models: ['m1'],
    }]
    injector = createSupplierInjector({
      getCatalog: () => catalog,
      log: () => {},
      flushIntervalMs: 15,
      portFile: portFilePath,
      mixStore: mixStorePath,
      activeWorkspaceStore: path.join(tmpAppData, 'active-ws.json'),
      hostConfigPath: path.join(tmpAppData, 'host-config.json'),
      healthStore: path.join(tmpAppData, 'health.json'),
      historyDir: path.join(tmpAppData, 'history'),
      uiStatePath: path.join(tmpAppData, 'ui-state.json'),
      auditLog: path.join(tmpAppData, 'audit.jsonl'),
    })
    for (let i = 0; i < 30 && !wsClient; i++) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.ok(wsClient, 'Mock CDP WebSocket should connect')
  })

  after(async () => {
    try { openAbortRes?.end?.() } catch {}
    injector?.stop()
    await new Promise(resolve => setTimeout(resolve, 80))
    await new Promise(resolve => cdpServer.close(resolve))
    await new Promise(resolve => provServer.close(resolve))
    if (prevAppData === undefined) delete process.env.APPDATA
    else process.env.APPDATA = prevAppData
    fs.rmSync(tmpAppData, { recursive: true, force: true })
  })

  it('keeps plugin.json, package.json, runtime.js, and injector status versions aligned', () => {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    const man = JSON.parse(fs.readFileSync(new URL('../../../plugin.json', import.meta.url), 'utf8'))
    const rt = fs.readFileSync(new URL('../runtime.js', import.meta.url), 'utf8')
    assert.equal(pkg.version, man.version)
    assert.ok(rt.includes(`const VERSION = '${pkg.version}'`))
    assert.equal(injector.status().version, pkg.version)
  })

  it('serializes delta evaluations so delta NEVER fires after complete and propagates conversationId', async () => {
    evalLog.length = 0
    delayDeltaEval = true
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_order', conversationId: 'convX', ref: 'p1::m1',
          messages: [{ role: 'user', content: 'fast' }],
        }),
      },
    })
    await new Promise(resolve => setTimeout(resolve, 180))
    delayDeltaEval = false
    const completeIdx = evalLog.findIndex(x => x.kind === 'complete')
    const lastDeltaIdx = evalLog.map(x => x.kind).lastIndexOf('delta')
    assert.ok(completeIdx !== -1)
    assert.ok(lastDeltaIdx < completeIdx, `Expected no delta after complete, got: ${evalLog.map(x => x.kind).join(',')}`)
    assert.ok(evalLog[completeIdx].expr.includes('"convX"'))
  })

  it('isolates concurrent requests so slow request keeps its own reasoning metadata', async () => {
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_slow', conversationId: 'conv1', ref: 'p1::m1', reasoning: 'high',
          messages: [{ role: 'user', content: 'req1' }],
        }),
      },
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_fast', conversationId: 'conv2', ref: 'p1::m1', reasoning: 'low',
          messages: [{ role: 'user', content: 'req2' }],
        }),
      },
    })
    await new Promise(resolve => setTimeout(resolve, 220))
    const lr = injector.status().lastRequest
    assert.equal(lr.id, 'r_slow')
    assert.equal(lr.reasoning, 'high')
    assert.equal(lr.status, 'ok')
  })

  it('redacts both raw and URL-encoded API keys in error messages', async () => {
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_err', conversationId: 'conv1', ref: 'p1::m1',
          messages: [{ role: 'user', content: 'secret-err' }],
        }),
      },
    })
    await new Promise(resolve => setTimeout(resolve, 100))
    const errCall = evalLog.find(x => x.kind === 'error')
    assert.ok(errCall)
    assert.equal(errCall.expr.includes('sk-key'), false)
    assert.equal(errCall.expr.includes('sk-key%2F'), false)
    assert.ok(errCall.expr.includes('[REDACTED]'))
  })

  it('handles abort requests cleanly', async () => {
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_abort', conversationId: 'conv1', ref: 'p1::m1',
          messages: [{ role: 'user', content: 'hang-for-stop' }],
        }),
      },
    })
    await new Promise(resolve => setTimeout(resolve, 40))
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({ type: 'abort', requestId: 'r_abort' }),
      },
    })
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.ok(evalLog.some(x => x.kind === 'stopped' && x.expr.includes('"r_abort"')))
  })

  it('uses safe DOM APIs (no innerHTML XSS) and renders lastRequest.error in sidecar Web UI', () => {
    assert.equal(SIDE_PANEL_HTML.includes('.innerHTML'), false)
    assert.ok(SIDE_PANEL_HTML.includes('textContent'))
    assert.ok(SIDE_PANEL_HTML.includes('lastRequest?.error'))
  })

  it('persists setMixConfig from CDP bridge and exposes it in injector.status()', async () => {
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({ type: 'setMixConfig', blindReviewMix: true, swarmMix: true }),
      },
    })
    await new Promise(resolve => setTimeout(resolve, 60))
    const saved = JSON.parse(fs.readFileSync(mixStorePath, 'utf8'))
    assert.equal(saved.blindReviewMix, true)
    assert.equal(saved.swarmMix, true)
    assert.equal(injector.status().mixConfig.blindReviewMix, true)
    assert.equal(injector.status().mixConfig.swarmMix, true)
  })

  it('runs chat-box tool loop with activeWorkspace and falls back cleanly if gateway rejects tools', async () => {
    const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-chat-ws-'))
    fs.writeFileSync(path.join(wsDir, 'hello.txt'), 'WORLD_FROM_FILE')
    injector.setWorkspace(wsDir)
    evalLog.length = 0

    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_tools', conversationId: 'convT', ref: 'p1::m1',
          toolsMode: 'web_readonly',
          messages: [{ role: 'user', content: 'tools-chat' }],
        }),
      },
    })
    await new Promise(resolve => setTimeout(resolve, 160))
    assert.ok(evalLog.some(x => x.kind === 'toolEvent' && x.expr.includes('read_file')))
    assert.ok(evalLog.some(x => x.kind === 'complete' && x.expr.includes('File says: OK')))

    // Graceful fallback when model rejects tools
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_notool', conversationId: 'convT', ref: 'p1::m1',
          toolsMode: 'web_readonly',
          messages: [{ role: 'user', content: 'unsupported-tools' }],
        }),
      },
    })
    await new Promise(resolve => setTimeout(resolve, 140))
    assert.ok(evalLog.some(x => x.kind === 'complete' && x.expr.includes('Fallback without tools OK')))

    fs.rmSync(wsDir, { recursive: true, force: true })
  })

  it('resolves DevToolsActivePort across win32, darwin, linux, and WSL2', async () => {
    const { resolvePortFile } = await import('../injector.mjs')
    assert.equal(
      resolvePortFile({ platform: 'darwin', env: {}, home: '/Users/alice', exists: () => false }),
      path.join('/Users/alice', 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'),
    )
    assert.equal(
      resolvePortFile({ platform: 'linux', env: { XDG_CONFIG_HOME: '/home/alice/.cfg' }, home: '/home/alice', exists: () => true }),
      path.join('/home/alice/.cfg', 'Antigravity', 'DevToolsActivePort'),
    )
    assert.equal(
      resolvePortFile({
        platform: 'linux',
        env: { WSL_DISTRO_NAME: 'Ubuntu' },
        home: '/home/alice',
        exists: p => p === '/mnt/c/Users' || p.includes('aliceWin'),
        readDir: () => ['Public', 'aliceWin'],
      }),
      path.join('/mnt/c/Users', 'aliceWin', 'AppData', 'Roaming', 'Antigravity', 'DevToolsActivePort'),
    )
  })

  async function requestOutcome(text, toolsMode = 'web_readonly') {
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: { name: '__agySupplierBridge', payload: JSON.stringify({
        type: 'complete', requestId: `r_${text}`, conversationId: 'convDrop',
        ref: 'p1::m1', toolsMode, messages: [{ role: 'user', content: text }],
      }) },
    })
    for (let attempt = 0; attempt < 100; attempt++) {
      const event = evalLog.find(x => ['complete', 'error'].includes(x.kind) && x.expr.includes(`"r_${text}"`))
      if (event) return event
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail(`No outcome for ${text}`)
  }

  it('retries a reasoning-only stream once and reports an error if no answer arrives', async () => {
    const recovered = await requestOutcome('empty-drop-once')
    assert.equal(recovered.kind, 'complete')
    assert.match(recovered.expr, /Recovered after empty drop/)
    const dropped = await requestOutcome('empty-drop-always')
    assert.equal(dropped.kind, 'error')
    assert.match(dropped.expr, /结束了响应流，但未返回回答/)
    const noTools = await requestOutcome('empty-drop-always', 'off')
    assert.equal(noTools.kind, 'error')
    assert.match(noTools.expr, /未返回回答/)
  })

  it('continues a length-limited response without executing a truncated tool call', async () => {
    const result = await requestOutcome('hit-length')
    assert.equal(result.kind, 'complete')
    assert.ok(result.expr.includes(JSON.stringify('const value = "continued";')))
    const truncated = await requestOutcome('truncated-tool')
    assert.equal(truncated.kind, 'error')
    assert.match(truncated.expr, /达到长度限制/)
    assert.ok(!evalLog.some(x => x.kind === 'toolEvent'))
  })

  it('compacts old large tool outputs and retains recent results', () => {
    const msgs = [
      { role: 'user', content: 'go' },
      ...Array.from({ length: 8 }, (_, idx) => ({
        role: 'tool',
        tool_call_id: `tc_${idx}`,
        content: `FILE_${idx}_CONTENT_` + 'x'.repeat(2000),
      })),
    ]
    const count = compactProtocolToolOutputs('openai', msgs, { maxTotalChars: 5000, keepRecent: 3, maxStaleChars: 400 })
    assert.equal(count, 5)
    assert.match(msgs[1].content, /tool output truncated/)
    assert.equal(msgs[1].content.length, 400)
    assert.equal(msgs.at(-1).content, 'FILE_7_CONTENT_' + 'x'.repeat(2000))
  })

  it('merges synthetic control prompts into trailing user messages for Anthropic and Gemini without mutating originals', () => {
    const note = '[control note]'

    const anthStrOrig = { role: 'user', content: 'hello' }
    const anthStr = [anthStrOrig]
    appendControlUserMessage('anthropic', anthStr, note)
    assert.equal(anthStr.length, 1)
    assert.equal(anthStr[0].content, 'hello\n\n[control note]')
    assert.equal(anthStrOrig.content, 'hello')

    const anthArrContent = [{ type: 'tool_result', tool_use_id: 'tu1', content: 'res' }]
    const anthArrOrig = { role: 'user', content: anthArrContent }
    const anthArr = [anthArrOrig]
    appendControlUserMessage('anthropic', anthArr, note)
    assert.equal(anthArr.length, 1)
    assert.deepEqual(anthArr[0].content, [
      { type: 'tool_result', tool_use_id: 'tu1', content: 'res' },
      { type: 'text', text: note },
    ])
    assert.equal(anthArrContent.length, 1)

    const gemTextParts = [{ text: 'hi gem' }]
    const gemTextOrig = { role: 'user', parts: gemTextParts }
    const gemText = [gemTextOrig]
    appendControlUserMessage('gemini', gemText, note)
    assert.equal(gemText.length, 1)
    assert.deepEqual(gemText[0].parts, [{ text: 'hi gem' }, { text: `\n\n${note}` }])
    assert.equal(gemTextParts.length, 1)

    const gemFnParts = [{ functionResponse: { name: 'read_file', response: { ok: true } } }]
    const gemFnOrig = { role: 'user', parts: gemFnParts }
    const gemFn = [gemFnOrig]
    appendControlUserMessage('gemini', gemFn, note)
    assert.equal(gemFn.length, 1)
    assert.deepEqual(gemFn[0].parts, [
      { functionResponse: { name: 'read_file', response: { ok: true } } },
      { text: `\n\n${note}` },
    ])
    assert.equal(gemFnParts.length, 1)

    for (const proto of ['openai', 'openai-responses']) {
      const list = [{ role: 'user', content: 'hi' }]
      appendControlUserMessage(proto, list, note)
      assert.equal(list.length, 2)
      assert.deepEqual(list[1], { role: 'user', content: note })
    }
  })

  it('tracks per-turn cache usage independently without leaking cacheCreationInputTokens across tool rounds', async () => {
    const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-usage-ws-'))
    fs.writeFileSync(path.join(wsDir, 'hello.txt'), 'USAGE_FILE_OK')
    injector.setWorkspace(wsDir)
    evalLog.length = 0
    try {
      wsClient.send({
        method: 'Runtime.bindingCalled',
        params: {
          name: '__agySupplierBridge',
          payload: JSON.stringify({
            type: 'complete', requestId: 'r_usage', conversationId: 'convUsage', ref: 'p1::m1',
            toolsMode: 'web_readonly',
            messages: [{ role: 'user', content: 'usage-multiturn' }],
          }),
        },
      })
      for (let i = 0; i < 100 && !evalLog.some(x => x.kind === 'complete' && x.expr.includes('"r_usage"')); i++) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      const completeEv = evalLog.find(x => x.kind === 'complete' && x.expr.includes('"r_usage"'))
      assert.ok(completeEv && completeEv.expr.includes('Usage turn 2 OK'))
      assert.deepEqual(injector.status().lastRequest.usage, {
        inputTokens: 200,
        outputTokens: 20,
        cacheReadInputTokens: 120,
      })
    } finally {
      fs.rmSync(wsDir, { recursive: true, force: true })
    }
  })

  it('validates full visible prefix, scope, opt-out flags, and safe long-tool-turn trimming for protocol history', async () => {
    const tmpHist = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-proto-hist-'))
    const prevOptOut = process.env.AGY_SUPPLIER_PROTOCOL_HISTORY
    try {
      delete process.env.AGY_SUPPLIER_PROTOCOL_HISTORY
      const hash = s => crypto.createHash('sha256').update(String(s || '').trim()).digest('hex').slice(0, 24)
      const provider = { id: 'p1', model: 'm1', protocol: 'openai', baseUrl: 'https://api.example/v1' }
      const scope = { baseUrl: 'https://api.example/v1', cwd: '/ws/a', toolsMode: 'web_readonly', allowExternalPaths: false }
      const png1 = 'data:image/png;base64,AAA='
      const png2 = 'data:image/png;base64,BBB='
      const u1 = { role: 'user', content: 'first question', images: [png1] }
      const a1 = { role: 'assistant', content: 'first answer' }
      const u2 = { role: 'user', content: 'second question' }
      const answer = 'Second reply body'
      const toolSummary = '[已执行工具步骤 (1 步)]\n- read_file(a.txt) [ok] -> a.txt L1-10'
      const prefixEntries = [u1, a1, u2].map(visibleMessageSig)

      saveProtocolHistory('conv_cont', {
        providerId: provider.id,
        model: provider.model,
        protocol: provider.protocol,
        baseUrl: scope.baseUrl,
        cwd: scope.cwd,
        toolsMode: scope.toolsMode,
        allowExternalPaths: scope.allowExternalPaths,
        messages: [
          { role: 'user', content: 'first question' },
          { role: 'assistant', content: 'first answer' },
          { role: 'user', content: 'second question' },
          { role: 'assistant', content: answer },
        ],
        prefixEntries,
        lastAnswerHash: hash(answer),
        lastToolSummaryHash: hash(`${toolSummary}\n\n${answer}`),
        updatedAt: 1234,
      }, tmpHist)
      const loaded = loadProtocolHistory('conv_cont', tmpHist)
      assert.deepEqual(loaded.prefixEntries, prefixEntries)
      assert.equal(loaded.baseUrl, scope.baseUrl)
      assert.equal(loaded.cwd, scope.cwd)
      assert.equal(loaded.toolsMode, scope.toolsMode)
      assert.equal(loaded.allowExternalPaths, false)
      assert.equal(loaded.lastAnswerHash, hash(answer))
      assert.equal(loaded.lastToolSummaryHash, hash(`${toolSummary}\n\n${answer}`))

      // Genuine multi-turn continuation (plain and exact tool-summary-prefixed)
      assert.equal(canReuseProtocolHistory(loaded, provider, [u1, a1, u2, { role: 'assistant', content: answer }, { role: 'user', content: 'follow up' }], scope), true)
      assert.equal(canReuseProtocolHistory(loaded, provider, [u1, a1, u2, { role: 'assistant', content: `${toolSummary}\n\n${answer}` }, { role: 'user', content: 'follow up' }], scope), true)

      // Editing the FIRST assistant reply must invalidate reuse
      assert.equal(canReuseProtocolHistory(loaded, provider, [u1, { role: 'assistant', content: 'edited first answer' }, u2, { role: 'assistant', content: answer }, { role: 'user', content: 'follow up' }], scope), false)
      // Changing or removing images in an earlier message must invalidate reuse
      assert.equal(canReuseProtocolHistory(loaded, provider, [{ ...u1, images: [png2] }, a1, u2, { role: 'assistant', content: answer }, { role: 'user', content: 'follow up' }], scope), false)
      assert.equal(canReuseProtocolHistory(loaded, provider, [{ role: 'user', content: 'first question' }, a1, u2, { role: 'assistant', content: answer }, { role: 'user', content: 'follow up' }], scope), false)
      // Tampered tool summary with matching answer suffix must invalidate reuse
      assert.equal(canReuseProtocolHistory(loaded, provider, [u1, a1, u2, { role: 'assistant', content: `[已执行工具步骤 (1 步)]\n- read_file(other.txt) [ok]\n\n${answer}` }, { role: 'user', content: 'follow up' }], scope), false)
      // Arbitrary prefix on last assistant answer must invalidate reuse
      assert.equal(canReuseProtocolHistory(loaded, provider, [u1, a1, u2, { role: 'assistant', content: `prefix ${answer}` }, { role: 'user', content: 'follow up' }], scope), false)
      // Single-turn fresh request / edited user turn / interleaved native turn
      assert.equal(canReuseProtocolHistory(loaded, provider, [{ role: 'user', content: 'unrelated new first turn' }], scope), false)
      assert.equal(canReuseProtocolHistory(loaded, provider, [u1, a1, { role: 'user', content: 'edited second' }, { role: 'assistant', content: answer }, { role: 'user', content: 'follow up' }], scope), false)
      assert.equal(canReuseProtocolHistory(loaded, provider, [u1, a1, u2, { role: 'assistant', content: answer }, { role: 'user', content: 'native q' }, { role: 'assistant', content: 'native a' }, { role: 'user', content: 'follow up' }], scope), false)
      // Provider / model / protocol / baseUrl / cwd / toolsMode / allowExternalPaths mismatch
      assert.equal(canReuseProtocolHistory(loaded, { ...provider, model: 'm2' }, [u1, a1, u2, { role: 'assistant', content: answer }, { role: 'user', content: 'follow up' }], scope), false)
      assert.equal(canReuseProtocolHistory(loaded, { ...provider, id: 'p2' }, [u1, a1, u2, { role: 'assistant', content: answer }, { role: 'user', content: 'follow up' }], scope), false)
      assert.equal(canReuseProtocolHistory(loaded, { ...provider, protocol: 'anthropic' }, [u1, a1, u2, { role: 'assistant', content: answer }, { role: 'user', content: 'follow up' }], scope), false)
      assert.equal(canReuseProtocolHistory(loaded, provider, [u1, a1, u2, { role: 'assistant', content: answer }, { role: 'user', content: 'follow up' }], { ...scope, baseUrl: 'https://other.example/v1' }), false)
      assert.equal(canReuseProtocolHistory(loaded, provider, [u1, a1, u2, { role: 'assistant', content: answer }, { role: 'user', content: 'follow up' }], { ...scope, cwd: '/ws/b' }), false)
      assert.equal(canReuseProtocolHistory(loaded, provider, [u1, a1, u2, { role: 'assistant', content: answer }, { role: 'user', content: 'follow up' }], { ...scope, toolsMode: 'full' }), false)
      assert.equal(canReuseProtocolHistory(loaded, provider, [u1, a1, u2, { role: 'assistant', content: answer }, { role: 'user', content: 'follow up' }], { ...scope, allowExternalPaths: true }), false)
      // Opt-out switches
      assert.equal(isProtocolHistoryEnabled({ ...provider, protocolHistory: false }), false)
      assert.equal(canReuseProtocolHistory(loaded, { ...provider, protocolHistory: false }, [u1, a1, u2, { role: 'assistant', content: answer }, { role: 'user', content: 'follow up' }], scope), false)
      process.env.AGY_SUPPLIER_PROTOCOL_HISTORY = '0'
      assert.equal(isProtocolHistoryEnabled(provider), false)
      assert.equal(canReuseProtocolHistory(loaded, provider, [u1, a1, u2, { role: 'assistant', content: answer }, { role: 'user', content: 'follow up' }], scope), false)
      delete process.env.AGY_SUPPLIER_PROTOCOL_HISTORY

      // Legacy entry missing prefixEntries / scope fields is safely rejected
      assert.equal(canReuseProtocolHistory({
        providerId: provider.id,
        model: provider.model,
        protocol: provider.protocol,
        messages: loaded.messages,
      }, provider, [u1, a1, u2, { role: 'assistant', content: answer }, { role: 'user', content: 'follow up' }], scope), false)

      // Long single tool turn: 1 user + 31 assistant/tool pairs (63 msgs > 60) must return null, NEVER an orphaned tool message
      const oneUser31Tools = [
        { role: 'user', content: 'big task' },
        ...Array.from({ length: 31 }, (_, i) => [
          { role: 'assistant', content: null, tool_calls: [{ id: `tc_${i}`, type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: `tc_${i}`, content: `out_${i}` },
        ]).flat(),
      ]
      assert.equal(oneUser31Tools.length, 63)
      assert.equal(trimMessagesHysteresis(oneUser31Tools), null)

      // Two-turn array where Turn 2 (43 msgs) starts before low-watermark cut (25): falls back backward to Turn 2's plain user boundary
      const twoTurnWithLongSecond = [
        ...Array.from({ length: 11 }, (_, i) => [
          { role: 'user', content: `old_u_${i}` },
          { role: 'assistant', content: `old_a_${i}` },
        ]).flat(),
        { role: 'user', content: 'turn2_user' },
        ...Array.from({ length: 21 }, (_, i) => [
          { role: 'assistant', content: null, tool_calls: [{ id: `t2_${i}`, type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: `t2_${i}`, content: `t2_out_${i}` },
        ]).flat(),
      ]
      assert.equal(twoTurnWithLongSecond.length, 65)
      const trimmedBack = trimMessagesHysteresis(twoTurnWithLongSecond)
      assert.ok(trimmedBack)
      assert.equal(trimmedBack[0].role, 'user')
      assert.equal(trimmedBack[0].content, 'turn2_user')
      assert.equal(trimmedBack.length, 43)

      // trimMessagesHysteresis skips Anthropic tool_result and Gemini functionResponse user messages
      const anthMsgs = [
        { role: 'user', content: 'start' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
        { role: 'assistant', content: 'done' },
        { role: 'user', content: 'plain next' },
        { role: 'assistant', content: 'final' },
      ]
      const anthTrimmed = trimMessagesHysteresis(anthMsgs, { highWatermark: 5, lowWatermark: 4 })
      assert.equal(anthTrimmed[0].content, 'plain next')

      const gemMsgs = [
        { role: 'user', parts: [{ text: 'start' }] },
        { role: 'model', parts: [{ functionCall: { name: 'read_file', args: {} } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { ok: true } } }] },
        { role: 'model', parts: [{ text: 'done' }] },
        { role: 'user', parts: [{ text: 'plain next' }] },
        { role: 'model', parts: [{ text: 'final' }] },
      ]
      const gemTrimmed = trimMessagesHysteresis(gemMsgs, { highWatermark: 5, lowWatermark: 4 })
      assert.equal(gemTrimmed[0].parts[0].text, 'plain next')

      // appendFinalProtocolReply strips unpaired tool calls when saving wrap-up/final reply
      const anthUnpaired = []
      appendFinalProtocolReply('anthropic', anthUnpaired, {
        text: 'wrap summary',
        toolCalls: [{ id: 'tu_1', name: 'read_file', arguments: {} }],
        rawContent: [{ type: 'text', text: 'wrap summary' }, { type: 'tool_use', id: 'tu_1', name: 'read_file', input: {} }],
      }, 'wrap summary')
      assert.deepEqual(anthUnpaired, [{ role: 'assistant', content: 'wrap summary' }])
      const anthClean = []
      const cleanBlocks = [{ type: 'thinking', thinking: 't', signature: 's' }, { type: 'text', text: 'ok' }]
      appendFinalProtocolReply('anthropic', anthClean, { text: 'ok', toolCalls: [], rawContent: cleanBlocks }, 'ok')
      assert.deepEqual(anthClean, [{ role: 'assistant', content: cleanBlocks }])

      const respUnpaired = []
      appendFinalProtocolReply('openai-responses', respUnpaired, {
        text: 'wrap resp',
        toolCalls: [{ id: 'fc_1', name: 'read_file', arguments: {} }],
        rawOutput: [{ type: 'function_call', call_id: 'fc_1', name: 'read_file', arguments: '{}' }],
      }, 'wrap resp')
      assert.deepEqual(respUnpaired, [{ role: 'assistant', content: 'wrap resp' }])
      const respClean = []
      const cleanOut = [{ type: 'reasoning', summary: [] }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }]
      appendFinalProtocolReply('openai-responses', respClean, { text: 'ok', toolCalls: [], rawOutput: cleanOut }, 'ok')
      assert.deepEqual(respClean, cleanOut)

      const gemUnpaired = []
      appendFinalProtocolReply('gemini', gemUnpaired, {
        text: 'wrap gem',
        toolCalls: [{ id: 'g_1', name: 'read_file', arguments: {} }],
        rawParts: [{ text: 'wrap gem' }, { functionCall: { name: 'read_file', args: {} } }],
      }, 'wrap gem')
      assert.deepEqual(gemUnpaired, [{ role: 'model', parts: [{ text: 'wrap gem' }] }])
      const gemClean = []
      const cleanParts = [{ thought: true, text: 't' }, { text: 'ok' }]
      appendFinalProtocolReply('gemini', gemClean, { text: 'ok', toolCalls: [], rawParts: cleanParts }, 'ok')
      assert.deepEqual(gemClean, [{ role: 'model', parts: cleanParts }])

      // P0-1: Synthetic control user messages (wrap-up, continuation, empty retry, thinking recovery) must NEVER act as turn boundaries
      const wrapPromptMsg = { role: 'user', content: '[Tool call round limit (30) reached for this turn. Do NOT call any more tools. Summarize your findings and completed work clearly, and briefly list what remains if the user asks to continue.]' }
      const contPromptMsg = { role: 'user', content: 'The answer hit the output limit. Continue the answer from where it stopped without repeating it.' }
      const emptyRetryMsg = { role: 'user', content: 'The previous stream ended without a response or tool call. Continue from the conversation above.' }
      const thinkRecMsg = { role: 'user', content: 'Your previous attempt hit the max output token limit while thinking before producing an answer or tool call. Keep your reasoning brief (a few short sentences) and immediately call the next small tool or give the answer.' }
      const longTurnWithWrap = [
        { role: 'user', content: 'real user prompt' },
        ...Array.from({ length: 30 }, (_, i) => [
          { type: 'reasoning', id: `rs_${i}`, summary: [] },
          { type: 'function_call', call_id: `fc_${i}`, name: 'read_file', arguments: '{}' },
          { type: 'function_call_output', call_id: `fc_${i}`, output: `out_${i}` },
        ]).flat(),
        wrapPromptMsg,
        { role: 'assistant', content: 'wrap answer' },
      ]
      assert.equal(trimMessagesHysteresis(longTurnWithWrap), null)
      for (const synth of [wrapPromptMsg, contPromptMsg, emptyRetryMsg, thinkRecMsg]) {
        const seq = [
          { role: 'user', content: 'real start' },
          ...Array.from({ length: 30 }, (_, i) => [
            { role: 'assistant', content: null, tool_calls: [{ id: `s_${i}`, type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
            { role: 'tool', tool_call_id: `s_${i}`, content: `o_${i}` },
          ]).flat(),
          synth,
          { role: 'assistant', content: 'final' },
        ]
        assert.equal(trimMessagesHysteresis(seq), null)
        assert.equal(protocolHistoryFitsBudget(seq, { maxTurns: 1 }), true)
      }
      const gemSynthSeq = [
        { role: 'user', parts: [{ text: 'real gem start' }] },
        { role: 'model', parts: [{ functionCall: { name: 'read_file', args: {} } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { ok: true } } }] },
        { role: 'model', parts: [{ text: 'partial' }] },
        { role: 'user', parts: [{ text: contPromptMsg.content }] },
        { role: 'model', parts: [{ text: 'continued' }] },
      ]
      assert.equal(trimMessagesHysteresis(gemSynthSeq, { highWatermark: 5, lowWatermark: 4 }), null)
      assert.equal(protocolHistoryFitsBudget(gemSynthSeq, { maxTurns: 1 }), true)

      // Poisoned cached protocol history starting with synthetic wrap-up prompt must be rejected
      const poisonedWrapProto = {
        ...loaded,
        messages: [wrapPromptMsg, { role: 'assistant', content: answer }],
        prefixEntries: [{ role: 'user', content: 'real user prompt' }].map(visibleMessageSig),
        lastAnswerHash: hash(answer),
        lastToolSummaryHash: '',
      }
      assert.equal(canReuseProtocolHistory(poisonedWrapProto, provider, [
        { role: 'user', content: 'real user prompt' },
        { role: 'assistant', content: answer },
        { role: 'user', content: 'continue' },
      ], scope), false)

      // P1-2: protocolHistoryFitsBudget validates heavy single openai-responses turn, turn bounds, and UTF-8 byte limits without silent truncation
      const heavyRespTurn = [
        { role: 'user', content: 'review repo' },
        ...Array.from({ length: 15 }, (_, r) => [
          { type: 'reasoning', id: `hr_${r}`, summary: [], encrypted_content: 'e'.repeat(120) },
          ...Array.from({ length: 5 }, (_, k) => ({ type: 'function_call', call_id: `h_${r}_${k}`, name: 'read_file', arguments: '{}' })),
          ...Array.from({ length: 5 }, (_, k) => ({ type: 'function_call_output', call_id: `h_${r}_${k}`, output: `out_${r}_${k}` })),
        ]).flat(),
        wrapPromptMsg,
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'final review' }] },
      ]
      assert.ok(heavyRespTurn.length > 150)
      assert.equal(protocolHistoryFitsBudget(heavyRespTurn), true)

      const mkTurns = n => Array.from({ length: n }, (_, i) => [
        { role: 'user', content: `u_${i}` },
        { role: 'assistant', content: `a_${i}` },
      ]).flat()
      assert.equal(protocolHistoryFitsBudget(mkTurns(25), { maxTurns: 24 }), false)
      assert.equal(protocolHistoryFitsBudget(mkTurns(25)), true)
      assert.equal(protocolHistoryFitsBudget(mkTurns(30)), true)
      assert.equal(protocolHistoryFitsBudget(mkTurns(31)), false)

      const byteTurns = Array.from({ length: 4 }, (_, i) => [
        { role: 'user', content: `bu_${i}_${'x'.repeat(200)}` },
        { role: 'assistant', content: `ba_${i}_${'y'.repeat(200)}` },
      ]).flat()
      assert.equal(protocolHistoryFitsBudget(byteTurns, { maxTurns: 24, maxBytes: 1200, maxSingleTurnBytes: 2000 }), false)
      assert.equal(protocolHistoryFitsBudget(byteTurns, { maxTurns: 24, maxBytes: 3000, maxSingleTurnBytes: 3000 }), true)

      const singleBetweenHighAndMax = [{ role: 'user', content: 'b'.repeat(1500) }, { role: 'assistant', content: 'ok' }]
      assert.equal(
        protocolHistoryFitsBudget(singleBetweenHighAndMax, { maxBytes: 1200, maxSingleTurnBytes: 2000 }),
        true,
      )
      assert.equal(
        protocolHistoryFitsBudget([{ role: 'user', content: 'z'.repeat(2100) }], { maxBytes: 1200, maxSingleTurnBytes: 2000 }),
        false,
      )
      assert.equal(protocolHistoryFitsBudget([{ role: 'assistant', content: 'orphan' }]), false)

      // R4: protocolHistoryFitsBudget counts UTF-8 bytes rather than UTF-16 string length
      const zhTurns = Array.from({ length: 4 }, (_, i) => [
        { role: 'user', content: `问${i}_${'中'.repeat(120)}` },
        { role: 'assistant', content: `答${i}_${'😀'.repeat(60)}` },
      ]).flat()
      const zhRawLen = JSON.stringify(zhTurns).length
      const zhUtf8Len = Buffer.byteLength(JSON.stringify(zhTurns), 'utf8')
      assert.ok(zhRawLen < 2000 && zhUtf8Len > 2000)
      assert.equal(protocolHistoryFitsBudget(zhTurns, { maxTurns: 24, maxBytes: 2000, maxSingleTurnBytes: 3000 }), false)
      assert.equal(
        protocolHistoryFitsBudget([{ role: 'user', content: '中'.repeat(800) }], { maxBytes: 1200, maxSingleTurnBytes: 2000 }),
        false,
      )

      // R3: hasInlineImageData detects base64 images across all 4 protocols
      assert.equal(hasInlineImageData([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA=' } }] }]), true)
      assert.equal(hasInlineImageData([{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/jpeg;base64,AAA=' }] }]), true)
      assert.equal(hasInlineImageData([{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA=' } }] }]), true)
      assert.equal(hasInlineImageData([{ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'AAA=' } }] }]), true)
      assert.equal(hasInlineImageData([{ role: 'user', content: 'text only' }]), false)

      // P1-1: compactTurns retains up to MAX_PERSISTED_TOOLS_PER_TURN (tail slice) and preserves total toolCount for exact hash parity
      const tools80 = Array.from({ length: 80 }, (_, i) => ({
        id: `id_${i}`, name: 'read_file', args: { path: `f${i}.txt` }, status: 'ok', summary: `f${i}.txt L1-5`,
      }))
      saveConversationHistory('conv_tools_80', [{ id: 't80', prompt: 'p', answer: 'a', at: 1, tools: tools80 }], tmpHist)
      const loaded80 = loadConversationHistory('conv_tools_80', tmpHist)[0]
      assert.equal(loaded80.tools.length, 80)
      assert.equal(loaded80.toolCount, undefined)

      const tools235 = Array.from({ length: 235 }, (_, i) => ({
        id: `id_${i}`, name: 'read_file', args: { path: `f${i}.txt` }, status: 'ok', summary: `f${i}.txt L1-5`,
      }))
      saveConversationHistory('conv_tools_235', [{ id: 't235', prompt: 'p', answer: 'a', at: 2, tools: tools235 }], tmpHist)
      const loaded235 = loadConversationHistory('conv_tools_235', tmpHist)[0]
      assert.equal(loaded235.tools.length, MAX_PERSISTED_TOOLS_PER_TURN)
      assert.equal(loaded235.tools[0].id, 'id_35')
      assert.equal(loaded235.tools.at(-1).id, 'id_234')
      assert.equal(loaded235.toolCount, 235)
      const recompacted235 = compactTurns([loaded235])[0]
      assert.equal(recompacted235.tools.length, MAX_PERSISTED_TOOLS_PER_TURN)
      assert.equal(recompacted235.toolCount, 235)

      const fullSummary235 = formatExecutedToolsSummary(tools235)
      const buildReloadedSummary = (tools, totalCount) => {
        const MAX_ITEMS = 30
        const total = Math.max(tools.length, Number.isFinite(Number(totalCount)) ? Math.floor(Number(totalCount)) : 0)
        const slice = tools.length > MAX_ITEMS ? tools.slice(-MAX_ITEMS) : tools
        const omitted = Math.max(0, total - slice.length)
        const lines = slice.map(item => `- ${item.name}(${item.args.path}) [${item.status}] -> ${item.summary}`)
        return `${omitted ? `[已执行工具步骤 (共 ${total} 步，省略前 ${omitted} 步)]` : `[已执行工具步骤 (${total} 步)]`}\n${lines.join('\n')}`
      }
      const reloadedSummary235 = buildReloadedSummary(loaded235.tools, loaded235.toolCount)
      assert.equal(reloadedSummary235, fullSummary235)
      const proto235 = {
        ...loaded,
        messages: [{ role: 'user', content: 'big review' }, { role: 'assistant', content: 'done' }],
        prefixEntries: [{ role: 'user', content: 'big review' }].map(visibleMessageSig),
        lastAnswerHash: hash('done'),
        lastToolSummaryHash: hash(`${fullSummary235}\n\ndone`),
      }
      assert.equal(canReuseProtocolHistory(proto235, provider, [
        { role: 'user', content: 'big review' },
        { role: 'assistant', content: `${reloadedSummary235}\n\ndone` },
        { role: 'user', content: 'continue' },
      ], scope), true)

      // Oversized saveProtocolHistory (>MAX_PROTOCOL_HISTORY_BYTES) clears any stale previous cache file
      assert.ok(loadProtocolHistory('conv_cont', tmpHist))
      const savedOversized = saveProtocolHistory('conv_cont', {
        providerId: provider.id,
        model: provider.model,
        protocol: provider.protocol,
        messages: [{ role: 'user', content: 'x'.repeat(MAX_PROTOCOL_HISTORY_BYTES + 16_000) }],
      }, tmpHist)
      assert.equal(savedOversized, null)
      assert.equal(loadProtocolHistory('conv_cont', tmpHist), null)

      // R4: saveProtocolHistory enforces UTF-8 byte length (Chinese text < 2M chars but > 2M UTF-8 bytes)
      saveProtocolHistory('conv_utf8', {
        providerId: provider.id,
        model: provider.model,
        protocol: provider.protocol,
        messages: [{ role: 'user', content: 'ok' }],
      }, tmpHist)
      assert.ok(loadProtocolHistory('conv_utf8', tmpHist))
      const zhOversized = '中'.repeat(750_000) // 750k chars, ~2.25 MB UTF-8
      assert.ok(zhOversized.length < MAX_PROTOCOL_HISTORY_BYTES)
      assert.ok(Buffer.byteLength(zhOversized, 'utf8') > MAX_PROTOCOL_HISTORY_BYTES)
      assert.equal(saveProtocolHistory('conv_utf8', {
        providerId: provider.id,
        model: provider.model,
        protocol: provider.protocol,
        messages: [{ role: 'user', content: zhOversized }],
      }, tmpHist), null)
      assert.equal(loadProtocolHistory('conv_utf8', tmpHist), null)

      // R9: saveConversationHistory([]) and MAX_PERSISTED_CONVS eviction both remove matching protocol cache
      saveProtocolHistory('conv_sync_clear', {
        providerId: provider.id,
        model: provider.model,
        protocol: provider.protocol,
        messages: [{ role: 'user', content: 'hi' }],
      }, tmpHist)
      saveConversationHistory('conv_sync_clear', [], tmpHist)
      assert.equal(loadProtocolHistory('conv_sync_clear', tmpHist), null)

      const evictDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-evict-sync-'))
      try {
        const baseSec = Math.floor(Date.now() / 1000) - 500
        for (let i = 0; i < 200; i++) {
          const id = `evict_${i}`
          const fp = path.join(evictDir, `${id}.json`)
          fs.writeFileSync(fp, JSON.stringify([{ id: 't1', prompt: 'p', answer: 'a', at: i }]))
          fs.utimesSync(fp, baseSec + i, baseSec + i)
        }
        saveProtocolHistory('evict_0', {
          providerId: provider.id,
          model: provider.model,
          protocol: provider.protocol,
          messages: [{ role: 'user', content: 'old' }],
        }, evictDir)
        assert.ok(loadProtocolHistory('evict_0', evictDir))
        saveConversationHistory('evict_new', [{ id: 'tn', prompt: 'new', answer: 'a', at: 9999 }], evictDir)
        assert.equal(fs.existsSync(path.join(evictDir, 'evict_0.json')), false)
        assert.equal(loadProtocolHistory('evict_0', evictDir), null)
      } finally {
        fs.rmSync(evictDir, { recursive: true, force: true })
      }
    } finally {
      if (prevOptOut === undefined) delete process.env.AGY_SUPPLIER_PROTOCOL_HISTORY
      else process.env.AGY_SUPPLIER_PROTOCOL_HISTORY = prevOptOut
      fs.rmSync(tmpHist, { recursive: true, force: true })
    }

    // Opt-out via AGY_SUPPLIER_PROTOCOL_HISTORY=0 prevents writing protocol cache
    const liveHistDir = path.join(tmpAppData, 'history')
    process.env.AGY_SUPPLIER_PROTOCOL_HISTORY = '0'
    evalLog.length = 0
    try {
      wsClient.send({
        method: 'Runtime.bindingCalled',
        params: {
          name: '__agySupplierBridge',
          payload: JSON.stringify({
            type: 'complete', requestId: 'r_no_proto', conversationId: 'convNoProto', ref: 'p1::m1',
            toolsMode: 'web_readonly',
            messages: [{ role: 'user', content: 'fast' }],
          }),
        },
      })
      for (let i = 0; i < 100 && !evalLog.some(x => x.kind === 'complete' && x.expr.includes('"r_no_proto"')); i++) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      assert.equal(loadProtocolHistory('convNoProto', liveHistDir), null)
    } finally {
      delete process.env.AGY_SUPPLIER_PROTOCOL_HISTORY
    }

    // Clearing conversation history via CDP saveHistory([]) also removes protocol cache
    saveProtocolHistory('conv_clear_test', {
      providerId: 'p1',
      model: 'm1',
      protocol: 'openai',
      messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }],
    }, liveHistDir)
    assert.ok(loadProtocolHistory('conv_clear_test', liveHistDir))
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({ type: 'saveHistory', conversationId: 'conv_clear_test', turns: [] }),
      },
    })
    for (let i = 0; i < 40 && loadProtocolHistory('conv_clear_test', liveHistDir); i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(loadProtocolHistory('conv_clear_test', liveHistDir), null)

    // P1-2: normal saveHistory keeps protocol cache intact; clearProtocol:true clears it even when turns remain
    const turn1 = { id: 'one', prompt: 'keep', answer: 'a', at: 1 }
    const turn2 = { id: 'two', prompt: 'removed', answer: 'removed answer', at: 2 }
    saveConversationHistory('conv_del_one', [turn1, turn2], liveHistDir)
    saveProtocolHistory('conv_del_one', {
      providerId: 'p1',
      model: 'm1',
      protocol: 'openai',
      messages: [
        { role: 'user', content: 'keep' },
        { role: 'assistant', content: 'a' },
        { role: 'user', content: 'removed' },
        { role: 'tool', content: 'removed output' },
      ],
    }, liveHistDir)
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({ type: 'saveHistory', conversationId: 'conv_del_one', turns: [turn1, turn2] }),
      },
    })
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.ok(loadProtocolHistory('conv_del_one', liveHistDir), 'normal saveHistory must preserve protocol cache')
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({ type: 'saveHistory', conversationId: 'conv_del_one', turns: [turn1], clearProtocol: true }),
      },
    })
    for (let i = 0; i < 40 && loadProtocolHistory('conv_del_one', liveHistDir); i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(loadConversationHistory('conv_del_one', liveHistDir).length, 1)
    assert.equal(loadProtocolHistory('conv_del_one', liveHistDir), null)

    // R2: Save path clears protocol history instead of saving truncated turns with full prefixEntries,
    // and reuse path preserves single heavy turn (<=1.936 MB) + "继续" intact or falls back cleanly when oversized.
    const heavy17 = 'H'.repeat(1_700_000)
    const heavy195 = 'Z'.repeat(1_950_000)
    const hash2 = s => crypto.createHash('sha256').update(String(s || '').trim()).digest('hex').slice(0, 24)
    const prevAllowExt = injector.status().mixConfig?.allowExternalPaths
    // Test 13 ("tracks per-turn cache usage...") deleted wsDir in finally, so executor.cwd became '' on fallback!
    const r2WsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-r2-ws-'))
    const r2Scope = {
      baseUrl: `http://127.0.0.1:${provPort}/v1`,
      cwd: r2WsDir,
      toolsMode: 'web_readonly',
      allowExternalPaths: false,
    }
    injector.setWorkspace(r2WsDir)
    const savedR2Heavy = saveProtocolHistory('conv_r2_heavy', {
      providerId: 'p1',
      model: 'm1',
      protocol: 'openai',
      ...r2Scope,
      messages: [
        { role: 'user', content: 'echo-prefix' },
        { role: 'assistant', content: heavy17 },
      ],
      prefixEntries: [{ role: 'user', content: 'echo-prefix' }].map(visibleMessageSig),
      lastAnswerHash: hash2('short-ans'),
    }, liveHistDir)
    assert.ok(savedR2Heavy, 'expected 1.7MB heavy turn to be saved')
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r2_keep_17', conversationId: 'conv_r2_heavy', ref: 'p1::m1',
          toolsMode: 'web_readonly',
          messages: [
            { role: 'user', content: 'echo-prefix' },
            { role: 'assistant', content: 'short-ans' },
            { role: 'user', content: '继续' },
          ],
        }),
      },
    })
    for (let i = 0; i < 100 && !evalLog.some(x => x.kind === 'complete' && x.expr.includes('"r2_keep_17"')); i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const r2KeepEv = evalLog.find(x => x.kind === 'complete' && x.expr.includes('"r2_keep_17"'))
    assert.ok(r2KeepEv && r2KeepEv.expr.includes('user:echo-prefix|assistant:HHHH'), `expected 1.7MB turn preserved, got ${r2KeepEv?.expr}`)

    saveProtocolHistory('conv_r2_multi_drop', {
      providerId: 'p1',
      model: 'm1',
      protocol: 'openai',
      ...r2Scope,
      messages: [
        { role: 'user', content: 'echo-prefix' },
        { role: 'assistant', content: 'A'.repeat(1_000_000) },
        { role: 'user', content: 'turn-2' },
        { role: 'assistant', content: 'B'.repeat(700_000) },
      ],
      prefixEntries: [
        { role: 'user', content: 'echo-prefix' },
        { role: 'assistant', content: 'a1' },
        { role: 'user', content: 'turn-2' },
      ].map(visibleMessageSig),
      lastAnswerHash: hash2('b2'),
    }, liveHistDir)
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r2_multi_clear', conversationId: 'conv_r2_multi_drop', ref: 'p1::m1',
          toolsMode: 'web_readonly',
          messages: [
            { role: 'user', content: 'echo-prefix' },
            { role: 'assistant', content: 'a1' },
            { role: 'user', content: 'turn-2' },
            { role: 'assistant', content: 'b2' },
            { role: 'user', content: 'turn-3' },
          ],
        }),
      },
    })
    for (let i = 0; i < 100 && !evalLog.some(x => x.kind === 'complete' && x.expr.includes('"r2_multi_clear"')); i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const r2MultiEv = evalLog.find(x => x.kind === 'complete' && x.expr.includes('"r2_multi_clear"'))
    assert.ok(r2MultiEv && r2MultiEv.expr.includes('user:echo-prefix|assistant:AAAA'), `expected reuse without silently dropping turn 1, got ${r2MultiEv?.expr}`)
    // After save, multi-turn > 1.6 MB must NOT save a truncated slice with full prefixEntries
    assert.equal(loadProtocolHistory('conv_r2_multi_drop', liveHistDir), null)

    saveProtocolHistory('conv_r2_over', {
      providerId: 'p1',
      model: 'm1',
      protocol: 'openai',
      ...r2Scope,
      messages: [
        { role: 'user', content: 'echo-prefix' },
        { role: 'assistant', content: heavy195 },
      ],
      prefixEntries: [{ role: 'user', content: 'echo-prefix' }].map(visibleMessageSig),
      lastAnswerHash: hash2('fallback-ans'),
    }, liveHistDir)
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r2_over_fb', conversationId: 'conv_r2_over', ref: 'p1::m1',
          toolsMode: 'web_readonly',
          messages: [
            { role: 'user', content: 'echo-prefix' },
            { role: 'assistant', content: 'fallback-ans' },
            { role: 'user', content: '继续' },
          ],
        }),
      },
    })
    for (let i = 0; i < 100 && !evalLog.some(x => x.kind === 'complete' && x.expr.includes('"r2_over_fb"')); i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const r2OverEv = evalLog.find(x => x.kind === 'complete' && x.expr.includes('"r2_over_fb"'))
    assert.ok(r2OverEv && r2OverEv.expr.includes('user:echo-prefix|assistant:fallback-ans|user:继续'), `expected fallback to visible history, got ${r2OverEv?.expr}`)

    // Turn-25 off-by-one: 24 prior completed turns + current prompt (25 user turns) must reuse and persist protocol history
    const prior24 = Array.from({ length: 24 }, (_, i) => [
      { role: 'user', content: i === 0 ? 'echo-prefix' : `u_${i}` },
      { role: 'assistant', content: `a_${i}` },
    ]).flat()
    const proto24 = prior24.slice()
    proto24[1] = { role: 'assistant', content: 'CACHED_A0' }
    saveProtocolHistory('conv_turn25', {
      providerId: 'p1',
      model: 'm1',
      protocol: 'openai',
      ...r2Scope,
      messages: proto24,
      prefixEntries: prior24.slice(0, -1).map(visibleMessageSig),
      lastAnswerHash: hash2('a_23'),
    }, liveHistDir)
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_turn25_reuse', conversationId: 'conv_turn25', ref: 'p1::m1',
          toolsMode: 'web_readonly',
          messages: [...prior24, { role: 'user', content: 'turn_25_prompt' }],
        }),
      },
    })
    for (let i = 0; i < 100 && !evalLog.some(x => x.kind === 'complete' && x.expr.includes('"r_turn25_reuse"')); i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const turn25Ev = evalLog.find(x => x.kind === 'complete' && x.expr.includes('"r_turn25_reuse"'))
    assert.ok(turn25Ev && turn25Ev.expr.includes('assistant:CACHED_A0'), `expected Turn 25 protocol reuse, got ${turn25Ev?.expr}`)
    const savedTurn25 = loadProtocolHistory('conv_turn25', liveHistDir)
    assert.ok(savedTurn25, 'expected 25-turn protocol history to remain persisted')
    assert.equal(savedTurn25.messages.length, 50)
    fs.rmSync(r2WsDir, { recursive: true, force: true })
  })

  it('forwards image attachments and falls back cleanly to text-only if gateway rejects vision', async () => {
    const png = 'data:image/png;base64,iVBORw0KGgo='
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_vision_ok', conversationId: 'convVis',
          ref: 'p1::m1', toolsMode: 'web_readonly',
          messages: [{ role: 'user', content: 'vision-ok', images: [png] }],
        }),
      },
    })
    for (let i = 0; i < 100 && !evalLog.some(x => x.kind === 'complete' && x.expr.includes('"r_vision_ok"')); i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const okEv = evalLog.find(x => x.kind === 'complete' && x.expr.includes('"r_vision_ok"'))
    assert.ok(okEv && okEv.expr.includes('vision:true'))
    // R3: raw base64 image payloads must not be persisted to history/protocol/
    assert.equal(loadProtocolHistory('convVis', path.join(tmpAppData, 'history')), null)

    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_vision_fb', conversationId: 'convVis',
          ref: 'p1::m1', toolsMode: 'web_readonly',
          messages: [{ role: 'user', content: 'vision-fallback', images: [png] }],
        }),
      },
    })
    for (let i = 0; i < 100 && !evalLog.some(x => x.kind === 'complete' && x.expr.includes('"r_vision_fb"')); i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const fbEv = evalLog.find(x => x.kind === 'complete' && x.expr.includes('"r_vision_fb"'))
    assert.ok(fbEv && fbEv.expr.includes('vision-text-fallback-ok'))
    const savedVisFb = loadProtocolHistory('convVis', path.join(tmpAppData, 'history'))
    assert.ok(savedVisFb, 'expected text-only fallback protocol history to be saved')
    assert.equal(hasInlineImageData(savedVisFb.messages), false)
    assert.equal(savedVisFb.prefixEntries[0].imageHashes, undefined)
  })

  it('ignores atime/metadata touches in snapshotCoreFiles and only changes when content changes', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-watch-'))
    const file = path.join(tmp, 'health.mjs')
    fs.writeFileSync(file, 'export const a = 1\n')
    const s1 = snapshotCoreFiles(tmp)
    // Simulate Windows NTFS atime / metadata update without changing bytes
    const now = new Date()
    fs.utimesSync(file, new Date(now.getTime() + 5000), new Date(now.getTime() + 5000))
    const s2 = snapshotCoreFiles(tmp)
    assert.equal(s2, s1, 'metadata/atime touch must NOT trigger sidecar reload')
    fs.writeFileSync(file, 'export const a = 2\n')
    const s3 = snapshotCoreFiles(tmp)
    assert.notEqual(s3, s1, 'real content change must be detected')
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('resolves configurable maxChatToolTurns (default 30, ceiling 100) and synthesizes a wrap-up answer on limit (Issue #13)', async () => {
    const tmpCfg = path.join(tmpAppData, 'custom-config.json')
    fs.writeFileSync(tmpCfg, JSON.stringify({ maxChatToolTurns: 45 }))
    assert.equal(resolveMaxChatToolTurns({ localConfigPath: path.join(tmpAppData, 'missing.json'), env: {} }), 30)
    assert.equal(resolveMaxChatToolTurns({ localConfigPath: path.join(tmpAppData, 'missing.json'), env: { AGY_SUPPLIER_MAX_CHAT_TOOL_TURNS: '55' } }), 55)
    assert.equal(resolveMaxChatToolTurns({ localConfigPath: tmpCfg, env: { AGY_SUPPLIER_MAX_CHAT_TOOL_TURNS: '55' } }), 45)
    assert.equal(resolveMaxChatToolTurns({ mixCfg: { maxChatToolTurns: 60 }, localConfigPath: tmpCfg, env: {} }), 60)
    assert.equal(resolveMaxChatToolTurns({ mixCfg: { maxChatToolTurns: -1 }, localConfigPath: tmpCfg, env: {} }), -1)
    assert.equal(resolveMaxChatToolTurns({ payloadMax: 'unlimited', mixCfg: { maxChatToolTurns: 60 }, localConfigPath: tmpCfg, env: {} }), -1)
    assert.equal(resolveMaxChatToolTurns({ payloadMax: 999, mixCfg: { maxChatToolTurns: 60 }, localConfigPath: tmpCfg, env: {} }), 100)

    const wsDir = path.join(tmpAppData, 'ws-wrap')
    fs.mkdirSync(wsDir, { recursive: true })
    fs.writeFileSync(path.join(wsDir, 'hello.txt'), 'WORLD_FROM_FILE')
    injector.setWorkspace(wsDir)
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_wrap_limit', conversationId: 'convWrap',
          ref: 'p1::m1', toolsMode: 'web_readonly', maxToolTurns: 2, locale: 'zh-CN',
          messages: [{ role: 'user', content: 'tools-limit-wrap' }],
        }),
      },
    })
    for (let i = 0; i < 120 && !evalLog.some(x => x.kind === 'complete' && x.expr.includes('"r_wrap_limit"')); i++) {
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    const doneEv = evalLog.find(x => x.kind === 'complete' && x.expr.includes('"r_wrap_limit"'))
    assert.ok(doneEv, 'hitting tool turn limit should complete with synthesized wrap-up instead of dropping everything')
    assert.ok(doneEv.expr.includes('Wrap-up summary from gathered tool results.'))
    assert.ok(doneEv.expr.includes('已达到本轮工具调用上限（2 轮），可回复「继续」接着执行。'))
    const wrappedProto = loadProtocolHistory('convWrap', path.join(tmpAppData, 'history'))
    assert.ok(wrappedProto, 'wrap-up turn should persist protocol history')
    assert.equal(wrappedProto.messages[0]?.role, 'user')
    assert.equal(wrappedProto.messages[0]?.content, 'tools-limit-wrap')
  })

  it('persists conversation history & UI state on disk and hydrates over CDP bridge (Issue #12)', async () => {
    const hDir = path.join(tmpAppData, 'history-unit')
    const uiFile = path.join(tmpAppData, 'ui-unit.json')
    saveConversationHistory('conv-disk-1', [{ id: 't1', prompt: 'hi', answer: 'hello', at: 100 }], hDir)
    assert.equal(loadConversationHistory('conv-disk-1', hDir)[0].answer, 'hello')
    saveUiState({ conversationId: 'conv-disk-1', selectedRef: 'p1::m1', lastSelection: 'p1::m1', reasoningRef: 'p1::m1', reasoning: 'high' }, uiFile)
    const ui = loadUiState(uiFile)
    assert.equal(ui.selections['conv-disk-1'], 'p1::m1')
    saveUiState({ conversationId: 'native', selectedRef: '' }, uiFile)
    assert.equal(loadUiState(uiFile).selections.native, '')
    assert.equal(ui.reasoning['p1::m1'], 'high')

    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: { name: '__agySupplierBridge', payload: JSON.stringify({ type: 'saveHistory', conversationId: 'convCdp', turns: [{ id: 't9', prompt: 'p9', answer: 'a9', at: 200 }] }) },
    })
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: { name: '__agySupplierBridge', payload: JSON.stringify({ type: 'saveUiState', conversationId: 'convCdp', selectedRef: 'p1::m1' }) },
    })
    await new Promise(resolve => setTimeout(resolve, 40))
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: { name: '__agySupplierBridge', payload: JSON.stringify({ type: 'loadHistory', conversationId: 'convCdp' }) },
    })
    for (let i = 0; i < 60 && !evalLog.some(x => x.kind === 'hydrateHistory'); i++) {
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    const hyd = evalLog.find(x => x.kind === 'hydrateHistory')
    assert.ok(hyd && hyd.expr.includes('"convCdp"') && hyd.expr.includes('"a9"') && hyd.expr.includes('"p1::m1"'))
  })

  it('resolves payload.cwd / file URI workspace for local file tools without requiring side panel open (Issue #14)', async () => {
    const autoDir = path.join(tmpAppData, 'auto-ws')
    fs.mkdirSync(autoDir, { recursive: true })
    fs.writeFileSync(path.join(autoDir, 'hello.txt'), 'WORLD_FROM_FILE')
    const uri = `file:///${autoDir.replace(/\\/g, '/')}`
    assert.equal(path.resolve(parseWorkspacePath(uri)), path.resolve(autoDir))

    injector.setWorkspace('')
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_cwd_uri', conversationId: 'convCwd',
          ref: 'p1::m1', toolsMode: 'full', cwd: uri,
          messages: [{ role: 'user', content: 'tools-chat' }],
        }),
      },
    })
    for (let i = 0; i < 100 && !evalLog.some(x => x.kind === 'complete' && x.expr.includes('"r_cwd_uri"')); i++) {
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    const okEv = evalLog.find(x => x.kind === 'complete' && x.expr.includes('"r_cwd_uri"'))
    assert.ok(okEv && okEv.expr.includes('File says: OK'))

    // Full mode with no workspace anywhere -> emits helpful workspace notice instead of silent web-only confusion
    injector.setWorkspace('')
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_no_ws', conversationId: 'convNoWs',
          ref: 'p1::m1', toolsMode: 'full', locale: 'zh-CN',
          messages: [{ role: 'user', content: 'hello' }],
        }),
      },
    })
    for (let i = 0; i < 100 && !evalLog.some(x => x.kind === 'complete' && x.expr.includes('"r_no_ws"')); i++) {
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    const noWsEv = evalLog.find(x => x.kind === 'complete' && x.expr.includes('"r_no_ws"'))
    assert.ok(noWsEv && noWsEv.expr.includes('未检测到已打开的工作目录'))
  })

  it('validates and safely opens file:// local links without executing scripts/binaries', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-local-link-'))
    const mp4 = path.join(tmp, 'demo video (1).mp4')
    const bat = path.join(tmp, 'run.bat')
    fs.writeFileSync(mp4, 'fake')
    fs.writeFileSync(bat, '@echo off')
    try {
      assert.equal(resolveLocalLinkTarget('javascript:alert(1)'), null)
      assert.equal(resolveLocalLinkTarget('https://example.com')?.kind, 'web')

      const mp4Url = `file:///${mp4.replace(/\\/g, '/')}#L10`
      const resolved = resolveLocalLinkTarget(mp4Url)
      assert.equal(resolved.exists, true)
      assert.equal(resolved.revealOnly, false)
      assert.equal(path.resolve(resolved.path), path.resolve(mp4))

      const calls = []
      const fakeSpawn = (cmd, args, opts) => {
        calls.push({ cmd, args, opts })
        return { unref() {}, on() {} }
      }
      const prevRunAsNode = process.env.ELECTRON_RUN_AS_NODE
      process.env.ELECTRON_RUN_AS_NODE = '1'
      let openMedia, openWeb
      try {
        openMedia = openLocalLink(mp4Url, { platform: 'win32', spawnImpl: fakeSpawn })
        openWeb = openLocalLink('https://example.com/a', { platform: 'win32', spawnImpl: fakeSpawn })
      } finally {
        if (prevRunAsNode === undefined) delete process.env.ELECTRON_RUN_AS_NODE
        else process.env.ELECTRON_RUN_AS_NODE = prevRunAsNode
      }
      assert.equal(openMedia.ok, true)
      assert.equal(calls[0].cmd, 'powershell.exe')
      assert.equal(calls[0].args[2], '-EncodedCommand')
      assert.ok(Buffer.from(calls[0].args[3], 'base64').toString('utf16le').includes('Shell.Application'))
      assert.equal(path.resolve(calls[0].opts.env.AGY_OPEN_TARGET), path.resolve(mp4))
      assert.equal(calls[0].opts.env.AGY_OPEN_BROWSER, '0')
      assert.equal(calls[0].opts.env.ELECTRON_RUN_AS_NODE, undefined)

      assert.equal(openWeb.ok, true)
      assert.equal(calls[1].cmd, 'powershell.exe')
      assert.equal(calls[1].args[2], '-EncodedCommand')
      assert.equal(calls[1].opts.env.AGY_OPEN_TARGET, 'https://example.com/a')
      assert.equal(calls[1].opts.env.AGY_OPEN_BROWSER, '1')
      assert.equal(calls[1].opts.env.ELECTRON_RUN_AS_NODE, undefined)

      const batUrl = `file:///${bat.replace(/\\/g, '/')}`
      const openExe = openLocalLink(batUrl, { platform: 'win32', spawnImpl: fakeSpawn })
      assert.equal(openExe.ok, true)
      assert.equal(openExe.revealOnly, true)
      assert.equal(calls[2].cmd, 'explorer.exe')
      assert.ok(calls[2].args[0].startsWith('/select,'))

      const missing = openLocalLink(`file:///${path.join(tmp, 'missing.mp4').replace(/\\/g, '/')}`, { platform: 'win32', spawnImpl: fakeSpawn })
      assert.equal(missing.ok, false)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('recovers from thinking-only max_tokens truncation by lowering reasoning effort', async () => {
    evalLog.length = 0
    wsClient.send({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agySupplierBridge',
        payload: JSON.stringify({
          type: 'complete', requestId: 'r_think_len', conversationId: 'convThinkLen',
          ref: 'p1::m1', toolsMode: 'web_readonly', reasoning: 'xhigh',
          messages: [{ role: 'user', content: 'thinking-hit-length' }],
        }),
      },
    })
    for (let i = 0; i < 100 && !evalLog.some(x => x.kind === 'complete' && x.expr.includes('"r_think_len"')); i++) {
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    const doneEv = evalLog.find(x => x.kind === 'complete' && x.expr.includes('"r_think_len"'))
    assert.ok(doneEv, 'should recover after thinking-only length truncation')
    assert.ok(doneEv.expr.includes('Recovered effort=low'))
  })

  it('loads local file:// imageUris securely (Issue #16) and tracks SSH remoteContext with per-host archive (Issue #15)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-img-ssh-'))
    const pngPath = path.join(tmp, 'sample.png')
    const txtPath = path.join(tmp, 'note.txt')
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
    fs.writeFileSync(pngPath, pngBytes)
    fs.writeFileSync(txtPath, 'plain text')
    try {
      const dataUrl = readLocalImageDataUrl(`file:///${pngPath.replace(/\\/g, '/')}`)
      assert.ok(dataUrl.startsWith('data:image/png;base64,'))
      assert.equal(readLocalImageDataUrl(`file:///${txtPath.replace(/\\/g, '/')}`), '')
      assert.equal(readLocalImageDataUrl('file:///C:/Users/dev/.ssh/id_rsa.png'), '')

      // Bridge complete with imageUris only (no inline data URL) should forward image to upstream
      evalLog.length = 0
      wsClient.send({
        method: 'Runtime.bindingCalled',
        params: {
          name: '__agySupplierBridge',
          payload: JSON.stringify({
            type: 'complete', requestId: 'r_img_uri', conversationId: 'convImgUri',
            ref: 'p1::m1', toolsMode: 'web_readonly',
            imageUris: [`file:///${pngPath.replace(/\\/g, '/')}`],
            messages: [{ role: 'user', content: 'vision-ok' }],
          }),
        },
      })
      for (let i = 0; i < 100 && !evalLog.some(x => x.kind === 'complete' && x.expr.includes('"r_img_uri"')); i++) {
        await new Promise(resolve => setTimeout(resolve, 15))
      }
      const okEv = evalLog.find(x => x.kind === 'complete' && x.expr.includes('"r_img_uri"'))
      assert.ok(okEv && okEv.expr.includes('vision:true'))

      // Bridge setWorkspace with SSH remote URI + setMixConfig archives per host
      wsClient.send({
        method: 'Runtime.bindingCalled',
        params: {
          name: '__agySupplierBridge',
          payload: JSON.stringify({
            type: 'setWorkspace',
            cwd: '',
            workspaceUri: 'vscode-remote://ssh-remote+ubuntu-dev/home/dev/project',
            isRemote: true,
          }),
        },
      })
      wsClient.send({
        method: 'Runtime.bindingCalled',
        params: {
          name: '__agySupplierBridge',
          payload: JSON.stringify({
            type: 'setMixConfig',
            blindReviewMix: true,
            swarmMix: false,
            chatToolsMode: 'full',
          }),
        },
      })
      await new Promise(resolve => setTimeout(resolve, 50))
      const st = injector.status()
      assert.equal(st.remoteContext.isRemoteWindow, true)
      assert.equal(st.remoteContext.remoteHost, 'ubuntu-dev')
      assert.equal(st.remoteContext.remotePath, '/home/dev/project')
      assert.ok(st.remoteContext.hostMixStore && fs.existsSync(st.remoteContext.hostMixStore))
      const hostSaved = JSON.parse(fs.readFileSync(st.remoteContext.hostMixStore, 'utf8'))
      assert.equal(hostSaved.blindReviewMix, true)
    } finally {
      injector.setWorkspace('', { clear: true })
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('targetPage matches legacy https and Antigravity 2.0 loopback http main windows while excluding subviews and unrelated local apps', () => {
    // Legacy HTTPS loopback main windows
    assert.equal(targetPage({ type: 'page', title: 'Antigravity', url: 'https://127.0.0.1:443/c/conv1' }), true)
    assert.equal(targetPage({ type: 'page', title: 'Workspace', url: 'https://localhost:8443/' }), true)
    assert.equal(targetPage({ type: 'page', title: '', url: 'https://[::1]:8443/c/abc' }), true)

    // Antigravity 2.0 dynamic-port HTTP loopback main windows (by title or Hub route)
    assert.equal(targetPage({ type: 'page', title: 'Antigravity', url: 'http://127.0.0.1:52341/' }), true)
    assert.equal(targetPage({ type: 'page', title: 'my-app - Antigravity', url: 'http://localhost:52341/' }), true)
    assert.equal(targetPage({ type: 'page', title: 'repo [SSH: prod-box]', url: 'http://127.0.0.1:52341/' }), true)
    assert.equal(targetPage({ type: 'page', title: 'repo (SSH: prod-box)', url: 'http://127.0.0.1:52341/' }), true)
    assert.equal(targetPage({ type: 'page', title: 'repo [WSL: Ubuntu-22.04]', url: 'http://[::1]:52341/' }), true)
    assert.equal(targetPage({ type: 'page', title: 'repo (WSL: Ubuntu)', url: 'http://127.0.0.1:52341/' }), true)
    assert.equal(targetPage({ type: 'page', title: 'Custom Chat Title', url: 'http://127.0.0.1:52341/c/conv_01-abc' }), true)
    assert.equal(targetPage({ type: 'page', title: '', url: 'http://127.0.0.1:52341/powertools' }), true)
    assert.equal(targetPage({ type: 'page', title: '', url: 'http://127.0.0.1:52341/customizations/plugins' }), true)
    assert.equal(targetPage({ type: 'page', title: '', url: 'http://127.0.0.1:52341/automations/' }), true)

    // Exclusions: subviews, extension views, non-page targets, credentials, non-loopback, no-port http, unrelated local apps
    assert.equal(targetPage({ type: 'page', parentId: 'root-page', title: 'Antigravity', url: 'https://127.0.0.1:443/c/conv1' }), false)
    assert.equal(targetPage({ type: 'page', parentId: 'root-page', title: 'Antigravity', url: 'http://127.0.0.1:52341/c/conv1' }), false)
    assert.equal(targetPage({ type: 'page', title: 'Antigravity', url: 'https://127.0.0.1:443/?extensionView=sidebar' }), false)
    assert.equal(targetPage({ type: 'page', title: 'Antigravity', url: 'http://127.0.0.1:52341/c/conv1?foo=1&extensionVariant=panel' }), false)
    assert.equal(targetPage({ type: 'iframe', title: 'Antigravity', url: 'http://127.0.0.1:52341/c/conv1' }), false)
    assert.equal(targetPage({ type: 'page', title: 'Antigravity', url: 'http://127.0.0.1/c/conv1' }), false)
    assert.equal(targetPage({ type: 'page', title: 'Antigravity', url: 'https://user:pass@127.0.0.1:443/c/conv1' }), false)
    assert.equal(targetPage({ type: 'page', title: 'Antigravity', url: 'http://192.168.1.5:52341/c/conv1' }), false)
    assert.equal(targetPage({ type: 'page', title: 'Antigravity', url: 'https://example.com/c/conv1' }), false)
    assert.equal(targetPage({ type: 'page', title: 'Vite + React', url: 'http://127.0.0.1:5173/' }), false)
    assert.equal(targetPage({ type: 'page', title: 'Sign In', url: 'http://localhost:3000/login' }), false)
    assert.equal(targetPage({ type: 'page', title: 'DevTools', url: 'devtools://devtools/bundled/inspector.html' }), false)
    assert.equal(targetPage(null), false)
    assert.equal(targetPage({}), false)
  })

  it('injects real runtime.js into Antigravity 2.0 loopback http page, completes a streaming request, and ignores sibling extension/local pages', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sup-http-cdp-'))
    let httpCdpServer
    let httpInjector
    const connectedIds = []
    const evalErrors = []
    let completedExpr = ''
    let wsRef = null
    try {
      const fakeEl = () => ({
        style: {},
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        setAttribute() {}, getAttribute: () => '', removeAttribute() {},
        appendChild(c) { return c }, remove() {}, addEventListener() {}, removeEventListener() {},
        querySelector: () => null, querySelectorAll: () => [], closest: () => null,
        getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 }),
        contains: () => false,
      })
      const sandbox = {
        console, setTimeout, clearTimeout, setInterval, clearInterval, URL, URLSearchParams,
        crypto: { randomUUID: () => 'http-e2e-uuid' },
        location: {
          protocol: 'http:', hostname: '127.0.0.1', port: '54321', origin: 'http://127.0.0.1:54321',
          pathname: '/c/conv-http-20', search: '', href: 'http://127.0.0.1:54321/c/conv-http-20',
        },
        navigator: { language: 'zh-CN', clipboard: { writeText: async () => {} } },
        document: {
          title: 'my-project - Antigravity',
          readyState: 'complete',
          documentElement: fakeEl(), head: fakeEl(), body: fakeEl(),
          createElement: () => fakeEl(), createTextNode: t => ({ nodeValue: t }),
          getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
          addEventListener() {}, removeEventListener() {},
        },
        MutationObserver: class { observe() {} disconnect() {} },
        ResizeObserver: class { observe() {} disconnect() {} },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        addEventListener() {}, removeEventListener() {},
        requestAnimationFrame: fn => setTimeout(fn, 0),
        cancelAnimationFrame: id => clearTimeout(id),
        getComputedStyle: () => ({ overflowY: 'visible', color: 'rgb(255,255,255)', backgroundColor: 'rgb(0,0,0)' }),
        __agySupplierBridge(payload) {
          wsRef?.send({ method: 'Runtime.bindingCalled', params: { name: '__agySupplierBridge', payload } })
        },
      }
      sandbox.window = sandbox
      sandbox.globalThis = sandbox
      sandbox.self = sandbox
      const ctx = vm.createContext(sandbox)

      let port = 0
      httpCdpServer = http.createServer((req, res) => {
        if (req.url === '/json/list') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify([
            {
              id: 'http-main',
              type: 'page',
              title: 'my-project - Antigravity',
              url: 'http://127.0.0.1:54321/c/conv-http-20',
              webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/http-main`,
            },
            {
              id: 'ext-panel',
              type: 'page',
              title: 'Antigravity',
              url: 'http://127.0.0.1:54321/?extensionView=sidepanel',
              webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/ext-panel`,
            },
            {
              id: 'child-view',
              type: 'page',
              parentId: 'http-main',
              title: 'Antigravity',
              url: 'http://127.0.0.1:54321/c/sub',
              webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/child-view`,
            },
            {
              id: 'local-vite',
              type: 'page',
              title: 'Local App',
              url: 'http://127.0.0.1:5173/',
              webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/local-vite`,
            },
          ]))
          return
        }
        res.writeHead(404); res.end()
      })
      httpCdpServer.on('upgrade', (req, socket) => {
        const id = req.url.split('/').pop()
        connectedIds.push(id)
        const key = req.headers['sec-websocket-key']
        const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
        const ws = attachWs(socket, raw => {
          const msg = JSON.parse(raw)
          if (msg.method === 'Runtime.evaluate') {
            try {
              if (msg.params.expression.includes('__agySupplierHost?.complete')) completedExpr = msg.params.expression
              const val = vm.runInContext(msg.params.expression, ctx)
              ws.send({ id: msg.id, result: { result: { value: val } } })
            } catch (err) {
              evalErrors.push(String(err?.stack || err))
              ws.send({ id: msg.id, result: { exceptionDetails: { text: String(err) } } })
            }
            return
          }
          ws.send({ id: msg.id, result: {} })
        })
        wsRef = ws
      })
      await new Promise(resolve => httpCdpServer.listen(0, '127.0.0.1', resolve))
      port = httpCdpServer.address().port
      const portFile = path.join(tmp, 'DevToolsActivePort')
      fs.writeFileSync(portFile, `${port}\n/devtools/browser/http-test\n`)

      httpInjector = createSupplierInjector({
        portFile,
        pollIntervalMs: 80,
        flushIntervalMs: 15,
        log: () => {},
        getCatalog: () => [{
          id: 'p1', name: 'Mock', protocol: 'openai',
          baseUrl: `http://127.0.0.1:${provPort}/v1`,
          apiKey: '[REDACTED:SECRET]',
          models: ['m1'],
        }],
        mixStore: path.join(tmp, 'mix.json'),
        agentsRulesFile: path.join(tmp, 'AGENTS.md'),
        historyDir: path.join(tmp, 'history'),
        uiStatePath: path.join(tmp, 'ui-state.json'),
        activeWorkspaceStore: path.join(tmp, 'ws.json'),
        hostConfigPath: path.join(tmp, 'host-config.json'),
        healthStore: path.join(tmp, 'health.json'),
        auditLog: path.join(tmp, 'audit.jsonl'),
      })

      for (let i = 0; i < 60 && httpInjector.status().installedPages < 1; i++) {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      const st = httpInjector.status()
      assert.equal(st.cdpState, 'ok')
      assert.equal(st.installedPages, 1)
      assert.deepEqual(connectedIds, ['http-main'])
      assert.equal(evalErrors.length, 0, evalErrors.join('\n'))
      assert.equal(sandbox.__agySupplier?.version, PKG_VERSION)

      sandbox.__agySupplierBridge(JSON.stringify({
        type: 'complete', requestId: 'req_http_e2e', conversationId: 'conv-http-20',
        ref: 'p1::m1', toolsMode: 'none', messages: [{ role: 'user', content: 'hello' }],
      }))
      for (let i = 0; i < 80 && !completedExpr; i++) {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      assert.ok(completedExpr.includes('T1T2'), `expected streaming response in http window, got: ${completedExpr}`)
      assert.equal(httpInjector.status().lastRequest?.status, 'ok')
    } finally {
      httpInjector?.stop()
      if (httpCdpServer) await new Promise(resolve => httpCdpServer.close(resolve))
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
