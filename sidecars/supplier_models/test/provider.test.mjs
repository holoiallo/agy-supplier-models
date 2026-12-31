import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import {
  buildRequestBody,
  buildTurnRequestBody,
  cleanImages,
  clearCacheFieldCapabilitiesForTest,
  endpointFor,
  nonStreamingEndpointFor,
  extractCacheUsage,
  extractDelta,
  extractError,
  extractReasoning,
  findModel,
  formatProtocolMessages,
  loadCatalog,
  normalizeMessages,
  publicCatalog,
  reasoningBudget,
  streamCompletion,
  streamTurnWithTools,
} from '../provider.mjs'

let server
let baseUrl = ''
let handler = (_req, res) => { res.writeHead(404); res.end() }

before(async () => {
  server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => handler(req, res, body))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  await new Promise(resolve => server.close(resolve))
})

const mkProviders = (protocol, url = `${baseUrl}/v1`, models = ['m1']) => [
  { id: 'p1', name: 'TestProv', protocol, baseUrl: url, apiKey: 'sk-test-secret-1234', models },
]

describe('provider.mjs catalog and endpoint normalization', () => {
  it('merges local over shared store and replaces models without unioning', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-prov-'))
    const shared = path.join(tmp, 'shared.json')
    const local = path.join(tmp, 'local.json')
    fs.writeFileSync(shared, JSON.stringify({
      providers: [
        { id: 'a', name: 'SharedA', protocol: 'openai', baseUrl: 'https://shared.example/v1', apiKey: 'k1', models: ['old1', 'old2'] },
        { id: 'b', name: 'SharedB', protocol: 'gemini', baseUrl: 'https://gem.example/v1beta', apiKey: 'k2', models: ['g1'] },
      ],
    }))
    fs.writeFileSync(local, JSON.stringify({
      providers: [
        { id: 'a', name: 'LocalA', protocol: 'openai', baseUrl: 'https://local.example/v1', apiKey: 'k_local', models: ['new1'] },
      ],
    }))
    const catalog = loadCatalog({ localStore: local, sharedStore: shared })
    assert.equal(catalog.length, 2)
    const a = catalog.find(p => p.id === 'a')
    assert.equal(a.name, 'LocalA')
    assert.equal(a.baseUrl, 'https://local.example/v1')
    assert.equal(a.apiKey, 'k_local')
    assert.deepEqual(a.models, ['new1'])
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('supports :: inside model names in findModel and publicCatalog', () => {
    const ps = mkProviders('openai', `${baseUrl}/v1`, ['org::model:v1'])
    const pub = publicCatalog(ps)
    assert.equal(pub[0].models[0].ref, 'p1::org::model:v1')
    const found = findModel('p1::org::model:v1', ps)
    assert.equal(found.model, 'org::model:v1')
  })

  it('normalizes endpoint URLs without duplicating paths', () => {
    assert.equal(endpointFor({ protocol: 'openai', baseUrl: 'https://api.ex.com', model: 'm' }).url, 'https://api.ex.com/v1/chat/completions')
    assert.equal(endpointFor({ protocol: 'openai', baseUrl: 'https://api.ex.com/v1', model: 'm' }).url, 'https://api.ex.com/v1/chat/completions')
    assert.equal(endpointFor({ protocol: 'openai', baseUrl: 'https://api.ex.com/v1/chat/completions', model: 'm' }).url, 'https://api.ex.com/v1/chat/completions')
    assert.equal(endpointFor({ protocol: 'openai-responses', baseUrl: 'https://api.ex.com/v1/responses', model: 'm' }).url, 'https://api.ex.com/v1/responses')
    assert.equal(endpointFor({ protocol: 'anthropic', baseUrl: 'https://api.ex.com/v1/messages', model: 'm' }).url, 'https://api.ex.com/v1/messages')
    assert.equal(
      endpointFor({ protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent', model: 'gemini-2.5-pro' }).url,
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
    )
  })

  it('preserves modelMeta from shared ai-providers.json and applies per-model maxTokens fallback', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sup-meta-'))
    const shared = path.join(tmp, 'ai-providers.json')
    const local = path.join(tmp, 'config.json')
    fs.writeFileSync(shared, JSON.stringify({
      providers: [{
        id: 'pt', name: 'PowerTools', protocol: 'openai', baseUrl: 'https://api.ex.com/v1', apiKey: 'k',
        maxTokens: 8192,
        models: ['m1', 'm2', 'm3'],
        modelMeta: {
          m1: { maxTokens: 4096, displayName: 'Model One' },
          m3: { maxTokens: 0 },
        },
      }],
    }))
    const catalog = loadCatalog({ localStore: local, sharedStore: shared })
    const m1 = findModel('pt::m1', catalog)
    const m2 = findModel('pt::m2', catalog)
    const m3 = findModel('pt::m3', catalog)
    assert.equal(m1.maxTokens, 4096)
    assert.equal(m1.meta.displayName, 'Model One')
    assert.equal(m2.maxTokens, 8192)
    assert.equal(m3.maxTokens, undefined)

    fs.writeFileSync(local, JSON.stringify({
      providers: [{
        id: 'pt', name: 'PowerTools', protocol: 'openai', baseUrl: 'https://api.ex.com/v1', apiKey: 'k',
        maxTokens: 0,
        models: ['m2'],
      }],
    }))
    const overridden = loadCatalog({ localStore: local, sharedStore: shared })
    assert.equal(findModel('pt::m2', overridden).maxTokens, undefined)
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('filters shared providers and specific model refs via excludeSharedIds, excludeSharedAll, and excludeRefs', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-prov-filter-'))
    const shared = path.join(tmp, 'shared.json')
    const local = path.join(tmp, 'local.json')
    fs.writeFileSync(shared, JSON.stringify({
      providers: [
        { id: 's1', name: 'S1', protocol: 'openai', baseUrl: 'https://s1.example/v1', apiKey: 'k1', models: ['m1', 'm2'] },
        { id: 's2', name: 'S2', protocol: 'gemini', baseUrl: 'https://s2.example/v1beta', apiKey: 'k2', models: ['g1'] },
      ],
    }))
    fs.writeFileSync(local, JSON.stringify({
      excludeSharedIds: ['s2'],
      excludeRefs: ['s1::m1', 'l1::drop'],
      providers: [
        { id: 'l1', name: 'L1', protocol: 'openai', baseUrl: 'https://l1.example/v1', apiKey: 'k3', models: ['keep', 'drop'] },
      ],
    }))
    const filtered = loadCatalog({ localStore: local, sharedStore: shared })
    assert.deepEqual(filtered.map(p => `${p.id}:${p.models.join(',')}`), ['s1:m2', 'l1:keep'])

    fs.writeFileSync(local, JSON.stringify({
      excludeSharedAll: true,
      providers: [
        { id: 'l1', name: 'L1', protocol: 'openai', baseUrl: 'https://l1.example/v1', apiKey: 'k3', models: ['keep'] },
      ],
    }))
    const localOnly = loadCatalog({ localStore: local, sharedStore: shared })
    assert.deepEqual(localOnly.map(p => `${p.id}:${p.models.join(',')}`), ['l1:keep'])
    fs.rmSync(tmp, { recursive: true, force: true })
  })
})

describe('provider.mjs request building and message normalization', () => {
  it('normalizes messages for anthropic and gemini to start with user and alternate', () => {
    const msgs = [
      { role: 'assistant', content: 'stale assistant' },
      { role: 'user', content: 'u1' },
      { role: 'user', content: 'u2' },
      { role: 'assistant', content: 'a1' },
    ]
    const norm = normalizeMessages(msgs, 'anthropic')
    assert.deepEqual(norm, [
      { role: 'user', content: 'u1\n\nu2' },
      { role: 'assistant', content: 'a1' },
    ])
  })

  it('builds protocol-specific bodies properly (including responses summary and optional openai max_tokens)', () => {
    assert.equal(reasoningBudget('xhigh'), 24576)
    const oai = buildRequestBody({ protocol: 'openai', model: 'o3' }, [{ role: 'user', content: 'hi' }], 'sys', 'high')
    assert.equal('max_tokens' in oai, false)
    assert.equal(oai.reasoning_effort, 'high')

    const resp = buildRequestBody({ protocol: 'openai-responses', model: 'gpt-5' }, [{ role: 'user', content: 'hi' }], 'sys', 'high')
    assert.deepEqual(resp.reasoning, { effort: 'high', summary: 'auto' })

    const anth = buildRequestBody({ protocol: 'anthropic', model: 'claude-4' }, [{ role: 'user', content: 'hi' }], 'sys', 'xhigh')
    assert.deepEqual(anth.thinking, { type: 'enabled', budget_tokens: 24576 })
    assert.equal(anth.max_tokens, 28672)
    assert.equal(anth.temperature, 1)

    const gem = buildRequestBody({ protocol: 'gemini', model: 'gemini-2.5' }, [{ role: 'user', content: 'hi' }], 'sys', 'medium')
    assert.deepEqual(gem.generationConfig.thinkingConfig, { thinkingBudget: 8192, includeThoughts: true })
  })

  it('exposes per-model reasoningEfforts from modelMeta and inference, and sanitizes unsupported effort on request', () => {
    const inferred = publicCatalog([{
      id: 'p1', name: 'P1', protocol: 'openai', baseUrl: 'https://api.ex.com/v1', apiKey: 'k',
      models: ['qwen4-35b-a3b', 'dm-auto-model/text.L1', 'kimi-k31', 'deepseek-v4.1-flash'],
    }])
    assert.deepEqual(inferred[0].models.map(m => [m.model, m.reasoningEfforts]), [
      ['qwen4-35b-a3b', ['off', 'low', 'high', 'xhigh']],
      ['dm-auto-model/text.L1', []],
      ['kimi-k31', ['low', 'medium', 'high']],
      ['deepseek-v4.1-flash', ['minimal', 'low', 'medium', 'high', 'max']],
    ])

    const explicit = publicCatalog([{
      id: 'p2', name: 'P2', protocol: 'openai', baseUrl: 'https://api.ex.com/v1', apiKey: 'k',
      models: ['custom-q', 'dsh-style', 'no-think'],
      modelMeta: {
        'custom-q': { reasoningEfforts: ['off', 'low', 'xhigh'] },
        'dsh-style': { reasoningEfforts: { off: null, minimal: 'minimal', high: 'high', max: 'max' } },
        'no-think': { reasoningEfforts: false },
      },
    }])
    assert.deepEqual(explicit[0].models.map(m => [m.model, m.reasoningEfforts]), [
      ['custom-q', ['off', 'low', 'xhigh']],
      ['dsh-style', ['minimal', 'high', 'max']],
      ['no-think', []],
    ])

    const qwenBody = buildRequestBody(
      { protocol: 'openai', model: 'qwen4-35b-a3b', meta: { reasoningEfforts: ['off', 'low', 'high', 'xhigh'] } },
      [{ role: 'user', content: 'hi' }],
      '',
      'medium',
    )
    assert.equal(qwenBody.reasoning_effort, 'high')

    const offBody = buildRequestBody(
      { protocol: 'openai', model: 'qwen4-35b-a3b', meta: { reasoningEfforts: ['off', 'low', 'high', 'xhigh'] } },
      [{ role: 'user', content: 'hi' }],
      '',
      'off',
    )
    assert.equal(offBody.reasoning_effort, 'off')

    const noThinkBody = buildRequestBody(
      { protocol: 'openai', model: 'dm-auto-model/text.L1', meta: { reasoningEfforts: [] } },
      [{ role: 'user', content: 'hi' }],
      '',
      'high',
    )
    assert.equal('reasoning_effort' in noThinkBody, false)
  })
})

describe('provider.mjs streaming, reasoning, and error handling', () => {
  it('streams OpenAI with UTF-8 split, BOM, CRLF, and reasoning_content', async () => {
    handler = (req, res) => {
      assert.equal(req.url, '/v1/chat/completions')
      res.writeHead(200, { 'content-type': 'Text/Event-Stream; charset=utf-8' })
      const bomAndFirst = Buffer.concat([
        Buffer.from('\uFEFFdata: {"choices":[{"delta":{"reasoning_content":"先想"}}]}\r\n\r\n'),
      ])
      const textChunk = Buffer.from('data: {"choices":[{"delta":{"content":"你好世界"}}]}\r\n\r\n')
      res.write(bomAndFirst)
      res.write(textChunk.subarray(0, 42))
      res.write(textChunk.subarray(42))
      res.end('data: {"choices":[{"delta":{"content":"!"}}]}\nevent: done')
    }
    let r = ''
    const full = await streamCompletion({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('openai'),
      onReasoning: d => { r += d },
    })
    assert.equal(r, '先想')
    assert.equal(full, '你好世界!')
  })

  it('splits inline <think>...</think> across chunks for OpenAI', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"<thi"}}]}\n\n')
      res.write('data: {"choices":[{"delta":{"content":"nk>step1</th"}}]}\n\n')
      res.write('data: {"choices":[{"delta":{"content":"ink>\\nfinal answer"}}]}\n\n')
      res.end('data: [DONE]\n\n')
    }
    let r = '', d = ''
    const full = await streamCompletion({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('openai'),
      onReasoning: x => { r += x },
      onDelta: x => { d += x },
    })
    assert.equal(r, 'step1')
    assert.equal(d, 'final answer')
    assert.equal(full, 'final answer')
  })

  it('does not duplicate output_text on OpenAI Responses SSE response.completed and extracts non-streaming reasoning', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"type":"response.reasoning_summary_text.delta","delta":"thought1"}\n\n')
      res.write('data: {"type":"response.output_text.delta","delta":"Hello "}\n\n')
      res.write('data: {"type":"response.output_text.delta","delta":"World"}\n\n')
      res.end('data: {"type":"response.completed","output_text":"Hello World"}\n\n')
    }
    let r = ''
    const full = await streamCompletion({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('openai-responses'),
      onReasoning: x => { r += x },
    })
    assert.equal(r, 'thought1')
    assert.equal(full, 'Hello World')

    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        output_text: 'resp answer',
        output: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'ns thought' }] }],
      }))
    }
    let r2 = ''
    const full2 = await streamCompletion({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('openai-responses'),
      onReasoning: x => { r2 += x },
    })
    assert.equal(r2, 'ns thought')
    assert.equal(full2, 'resp answer')
  })

  it('rejects incomplete Responses before dispatching tools or reporting success', async () => {
    const opts = {
      providers: mkProviders('openai-responses'), ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
    }
    for (const isStreaming of [false, true]) {
      handler = (_req, res) => {
        const response = {
          status: 'incomplete', incomplete_details: { reason: 'content_filter' },
          output: [{ type: 'function_call', name: 'read_file', arguments: '{}' }],
          output_text: 'Partial answer',
        }
        if (isStreaming) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Partial answer' })}\n\n`)
          res.end(`data: ${JSON.stringify({ type: 'response.incomplete', response })}\n\n`)
        } else {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(response))
        }
      }
      await assert.rejects(streamTurnWithTools(opts), /在响应完成前已停止/)
      await assert.rejects(streamCompletion(opts), /在响应完成前已停止/)
    }
  })

  it('rejects truncated Responses tool calls while preserving text-only continuation', async () => {
    const opts = {
      providers: mkProviders('openai-responses'), ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
    }
    for (const isStreaming of [false, true]) {
      for (const hasToolCall of [true, false]) {
        handler = (_req, res) => {
          const tool = { type: 'function_call', id: 'fc1', call_id: 'call1', name: 'read_file', arguments: '{' }
          const response = {
            status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
            output: hasToolCall && !isStreaming ? [tool] : [], output_text: 'Partial text',
          }
          if (isStreaming) {
            res.writeHead(200, { 'content-type': 'text/event-stream' })
            res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Partial text' })}\n\n`)
            if (hasToolCall) res.write(`data: ${JSON.stringify({ type: 'response.output_item.added', item: tool })}\n\n`)
            res.end(`data: ${JSON.stringify({ type: 'response.incomplete', response })}\n\n`)
          } else {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify(response))
          }
        }
        if (hasToolCall) {
          await assert.rejects(streamTurnWithTools(opts), /未完成工具调用/)
        } else {
          const result = await streamTurnWithTools(opts)
          assert.equal(result.finishReason, 'max_output_tokens')
          assert.equal(result.text, 'Partial text')
          assert.deepEqual(result.toolCalls, [])
        }
      }
    }
  })

  it('extracts Anthropic non-streaming thinking and rejects SSE error events', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        content: [
          { type: 'thinking', thinking: 'deep thought' },
          { type: 'text', text: 'claude answer' },
        ],
      }))
    }
    let r = ''
    const full = await streamCompletion({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('anthropic'),
      onReasoning: x => { r += x },
    })
    assert.equal(r, 'deep thought')
    assert.equal(full, 'claude answer')

    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n')
    }
    await assert.rejects(streamCompletion({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('anthropic'),
    }), /Overloaded/)
  })

  it('supports Gemini non-streaming JSON arrays and rejects HTTP 200 error payloads', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify([
        { candidates: [{ content: { parts: [{ thought: true, text: 'gem think' }] } }] },
        { candidates: [{ content: { parts: [{ text: 'gem answer' }] } }] },
      ]))
    }
    let r = ''
    const full = await streamCompletion({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('gemini', `${baseUrl}/v1beta`),
      onReasoning: x => { r += x },
    })
    assert.equal(r, 'gem think')
    assert.equal(full, 'gem answer')

    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'insufficient_quota' } }))
    }
    await assert.rejects(streamCompletion({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('openai'),
    }), /insufficient_quota/)
  })

  it('throws on empty response and extracts generic relay errors', async () => {
    assert.equal(extractError({ protocol: 'openai' }, { code: 429, msg: 'rate limited' }), 'rate limited')
    assert.equal(extractDelta({ protocol: 'openai-responses' }, { type: 'response.completed', output_text: 'dup' }, { streaming: true }), '')
    assert.equal(extractReasoning({ protocol: 'anthropic' }, { content: [{ type: 'thinking', thinking: 't' }] }), 't')

    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: [DONE]\n\n')
    }
    await assert.rejects(streamCompletion({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('openai'),
    }), /空内容/)
  })

  it('aborts in-flight stream cleanly', async () => {
    const ac = new AbortController()
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"part1"}}]}\n\n')
      setTimeout(() => ac.abort(new Error('用户停止生成')), 25)
    }
    let partial = ''
    await assert.rejects(streamCompletion({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('openai'),
      signal: ac.signal,
      onDelta: d => { partial += d },
    }))
    assert.equal(partial, 'part1')
  })

  it('streams tool_calls + text/reasoning deltas in streamTurnWithTools across all 4 protocols', async () => {
    const toolDef = [{ name: 'web_search', description: 'search', parameters: { type: 'object', properties: { query: { type: 'string' } } } }]

    // 1. OpenAI SSE split tool_calls
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"reasoning_content":"think","tool_calls":[{"index":0,"id":"c1","function":{"name":"web_","arguments":"{\\"qu"}}]}}]}\n\n')
      res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"search","arguments":"ery\\":\\"ai\\"}"}}]}}]}\n\n')
      res.end('data: [DONE]\n\n')
    }
    let rOai = ''
    const oai = await streamTurnWithTools({
      ref: 'p1::m1', messages: [{ role: 'user', content: 'hi' }], tools: toolDef,
      providers: mkProviders('openai'), onReasoning: d => { rOai += d },
    })
    assert.equal(rOai, 'think')
    assert.deepEqual(oai.toolCalls, [{ id: 'c1', name: 'web_search', arguments: { query: 'ai' } }])

    // 2. OpenAI Responses SSE function_call_arguments.delta
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"type":"response.output_item.added","item":{"id":"it1","type":"function_call","call_id":"rc1","name":"web_search","arguments":""}}\n\n')
      res.write('data: {"type":"response.function_call_arguments.delta","item_id":"it1","delta":"{\\"query\\":\\"node\\"}"}\n\n')
      res.end('data: {"type":"response.completed"}\n\n')
    }
    const resp = await streamTurnWithTools({
      ref: 'p1::m1', messages: [{ role: 'user', content: 'hi' }], tools: toolDef,
      providers: mkProviders('openai-responses'),
    })
    assert.deepEqual(resp.toolCalls, [{ id: 'rc1', name: 'web_search', arguments: { query: 'node' } }])

    // 3. Anthropic SSE input_json_delta
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu1","name":"web_search","input":{}}}\n\n')
      res.write('data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\":\\"claude\\"}"}}\n\n')
      res.end('data: {"type":"content_block_stop","index":0}\n\n')
    }
    const anth = await streamTurnWithTools({
      ref: 'p1::m1', messages: [{ role: 'user', content: 'hi' }], tools: toolDef,
      providers: mkProviders('anthropic'),
    })
    assert.deepEqual(anth.toolCalls, [{ id: 'tu1', name: 'web_search', arguments: { query: 'claude' } }])

    // 4. Gemini SSE functionCall
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"gp"},{"functionCall":{"name":"web_search","args":{"query":"gem"}}}]}}]}\n\n')
    }
    const gem = await streamTurnWithTools({
      ref: 'p1::m1', messages: [{ role: 'user', content: 'hi' }], tools: toolDef,
      providers: mkProviders('gemini', `${baseUrl}/v1beta`),
    })
    assert.equal(gem.reasoning, 'gp')
    assert.deepEqual(gem.toolCalls, [{ id: 'gem_fc_0', name: 'web_search', arguments: { query: 'gem' } }])
  })

  it('serializes multimodal image attachments cleanly across all 4 protocols and filters invalid URLs', () => {
    const png = 'data:image/png;base64,iVBORw0KGgo='
    assert.equal(cleanImages([png, 'data:image/png;base64,   ', 'javascript:alert(1)', 'https://evil.test/x.png']).length, 1)
    const msgs = [{ role: 'user', content: 'describe this', images: [png] }]

    const oai = formatProtocolMessages(msgs, 'openai')
    assert.deepEqual(oai[0].content, [
      { type: 'text', text: 'describe this' },
      { type: 'image_url', image_url: { url: png } },
    ])

    const resp = formatProtocolMessages(msgs, 'openai-responses')
    assert.deepEqual(resp[0].content, [
      { type: 'input_text', text: 'describe this' },
      { type: 'input_image', image_url: png },
    ])

    const anth = formatProtocolMessages(msgs, 'anthropic')
    assert.deepEqual(anth[0].content, [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
      { type: 'text', text: 'describe this' },
    ])

    const gem = formatProtocolMessages(msgs, 'gemini')
    assert.deepEqual(gem[0].parts, [
      { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } },
      { text: 'describe this' },
    ])
  })

  it('emits onToolDelta progress while streaming large OpenAI tool_calls arguments', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"write_file","arguments":"{\\"path\\":\\"demo.html\\","}}]}}]}\n\n')
      res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"content\\":\\"<html>AAA</html>\\"}"}}]}}]}\n\n')
      res.end('data: [DONE]\n\n')
    }
    const progress = []
    const res = await streamTurnWithTools({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'build demo' }],
      tools: [{ name: 'write_file', description: 'write', parameters: { type: 'object' } }],
      providers: mkProviders('openai'),
      onToolDelta: info => progress.push(info),
    })
    assert.equal(res.toolCalls[0].name, 'write_file')
    assert.equal(progress.length, 2)
    assert.ok(progress[1].argsChars > progress[0].argsChars)
  })

  it('detects SSE : keepalive comments and enforces keepaliveTimeoutMs when upstream sends only keepalives', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(': keepalive\n\n')
      res.write(': keepalive\n\n')
      res.write('data: {"choices":[{"delta":{"content":"finally"}}]}\n\n')
      res.end('data: [DONE]\n\n')
    }
    let connected = 0
    const keepalives = []
    const res = await streamTurnWithTools({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('openai'),
      onConnected: () => { connected++ },
      onKeepalive: info => keepalives.push(info),
    })
    assert.equal(connected, 1)
    assert.equal(keepalives.length, 2)
    assert.equal(res.text, 'finally')

    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(': keepalive\n\n')
      setTimeout(() => {
        res.write(': keepalive\n\n')
        res.end()
      }, 30)
    }
    await assert.rejects(
      streamTurnWithTools({
        ref: 'p1::m1',
        messages: [{ role: 'user', content: 'hi' }],
        providers: mkProviders('openai'),
        keepaliveTimeoutMs: 10,
      }),
      /保活心跳/,
    )
  })

  it('applies session affinity, prompt_cache_key toggles, Anthropic non-thinking cache breakpoints, and usage parsing', () => {
    const prevHeader = process.env.AGY_SUPPLIER_SESSION_HEADER
    const prevKey = process.env.AGY_SUPPLIER_PROMPT_CACHE_KEY
    const prevStreamOpts = process.env.AGY_SUPPLIER_STREAM_OPTIONS
    try {
      delete process.env.AGY_SUPPLIER_SESSION_HEADER
      delete process.env.AGY_SUPPLIER_PROMPT_CACHE_KEY
      delete process.env.AGY_SUPPLIER_STREAM_OPTIONS

      const oai = { protocol: 'openai', baseUrl: 'https://api.example/v1', apiKey: 'k', model: 'm1' }
      const oaiOtherKey = { ...oai, apiKey: 'k2' }
      const oaiOtherBase = { ...oai, baseUrl: 'https://other.example/v1' }
      const scopedSid = endpointFor(oai, { sessionId: 'conv_123' }).headers['x-session-id']
      assert.match(scopedSid, /^agy_[a-f0-9]{32}$/)
      assert.notEqual(scopedSid, 'conv_123')
      assert.equal(endpointFor(oai, { sessionId: 'conv_123' }).headers['x-session-id'], scopedSid)
      assert.notEqual(endpointFor(oai, { sessionId: 'conv_456' }).headers['x-session-id'], scopedSid)
      assert.notEqual(endpointFor(oaiOtherKey, { sessionId: 'conv_123' }).headers['x-session-id'], scopedSid)
      assert.notEqual(endpointFor(oaiOtherBase, { sessionId: 'conv_123' }).headers['x-session-id'], scopedSid)
      assert.equal(endpointFor({ ...oai, sessionAffinityHeader: false }, { sessionId: 'conv_123' }).headers['x-session-id'], undefined)
      process.env.AGY_SUPPLIER_SESSION_HEADER = '0'
      assert.equal(endpointFor(oai, { sessionId: 'conv_123' }).headers['x-session-id'], undefined)
      delete process.env.AGY_SUPPLIER_SESSION_HEADER

      const body = buildRequestBody(oai, [{ role: 'user', content: 'hi' }], 'sys', '', { sessionId: 'conv_123' })
      assert.equal(body.prompt_cache_key, scopedSid)
      assert.deepEqual(body.stream_options, { include_usage: true })
      const turnBody = buildTurnRequestBody(oai, [{ role: 'user', content: 'hi' }], 'sys', '', [], true, { sessionId: 'conv_123' })
      assert.equal(turnBody.prompt_cache_key, scopedSid)
      process.env.AGY_SUPPLIER_STREAM_OPTIONS = '0'
      assert.equal(buildRequestBody(oai, [{ role: 'user', content: 'hi' }], 'sys', '', { sessionId: 'conv_123' }).stream_options, undefined)
      assert.equal(buildTurnRequestBody(oai, [{ role: 'user', content: 'hi' }], 'sys', '', [], true, { sessionId: 'conv_123' }).stream_options, undefined)
      delete process.env.AGY_SUPPLIER_STREAM_OPTIONS
      assert.equal(buildRequestBody({ ...oai, promptCacheKey: false }, [{ role: 'user', content: 'hi' }], 'sys', '', { sessionId: 'conv_123' }).prompt_cache_key, undefined)
      process.env.AGY_SUPPLIER_PROMPT_CACHE_KEY = '0'
      assert.equal(buildTurnRequestBody(oai, [{ role: 'user', content: 'hi' }], 'sys', '', [], true, { sessionId: 'conv_123' }).prompt_cache_key, undefined)
      delete process.env.AGY_SUPPLIER_PROMPT_CACHE_KEY

      const anth = { protocol: 'anthropic', baseUrl: 'https://api.example/v1', apiKey: 'k', model: 'claude' }
      const anthTurn = buildTurnRequestBody(
        anth,
        [
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'kept block' },
              { type: 'thinking', thinking: 'hmm' },
              { type: 'redacted_thinking', data: 'abc' },
              { type: 'text', text: '' },
            ],
          },
          { role: 'user', content: 'next' },
        ],
        'sys prompt',
        '',
        [{ name: 'read_file', description: 'read', parameters: { type: 'object' } }],
        true,
      )
      assert.deepEqual(anthTurn.system[0].cache_control, { type: 'ephemeral' })
      assert.deepEqual(anthTurn.tools[0].cache_control, { type: 'ephemeral' })
      assert.deepEqual(anthTurn.messages[0].content[0].cache_control, { type: 'ephemeral' })
      assert.equal(anthTurn.messages[0].content[1].cache_control, undefined)
      assert.equal(anthTurn.messages[0].content[2].cache_control, undefined)
      assert.equal(anthTurn.messages[0].content[3].cache_control, undefined)

      const anthAllThinking = buildTurnRequestBody(
        anth,
        [
          { role: 'assistant', content: [{ type: 'thinking', thinking: 'only think' }] },
          { role: 'user', content: 'next' },
        ],
        'sys',
        '',
        [],
        true,
      )
      assert.equal(anthAllThinking.messages[0].content[0].cache_control, undefined)

      assert.deepEqual(extractCacheUsage({ usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 80 } } }), { inputTokens: 100, outputTokens: 10, cachedTokens: 80 })
      assert.deepEqual(extractCacheUsage({ response: { usage: { input_tokens: 200, output_tokens: 20, input_tokens_details: { cached_tokens: 150 } } } }), { inputTokens: 200, outputTokens: 20, cachedTokens: 150 })
      assert.deepEqual(extractCacheUsage({ usage: { prompt_tokens: 300, prompt_cache_hit_tokens: 256 } }), { inputTokens: 300, cachedTokens: 256 })
      assert.deepEqual(extractCacheUsage({ message: { usage: { input_tokens: 50, cache_read_input_tokens: 40, cache_creation_input_tokens: 10 } } }), { inputTokens: 50, cacheReadInputTokens: 40, cacheCreationInputTokens: 10 })
      assert.deepEqual(extractCacheUsage({ usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 30, cachedContentTokenCount: 300 } }), { inputTokens: 400, outputTokens: 30, cachedContentTokenCount: 300 })
    } finally {
      if (prevHeader === undefined) delete process.env.AGY_SUPPLIER_SESSION_HEADER
      else process.env.AGY_SUPPLIER_SESSION_HEADER = prevHeader
      if (prevKey === undefined) delete process.env.AGY_SUPPLIER_PROMPT_CACHE_KEY
      else process.env.AGY_SUPPLIER_PROMPT_CACHE_KEY = prevKey
      if (prevStreamOpts === undefined) delete process.env.AGY_SUPPLIER_STREAM_OPTIONS
      else process.env.AGY_SUPPLIER_STREAM_OPTIONS = prevStreamOpts
    }
  })

  it('automatically degrades unsupported prompt_cache_key and stream_options on 400/422 and remembers capability', async () => {
    const received = []
    clearCacheFieldCapabilitiesForTest()
    try {
      handler = (_req, res, rawBody) => {
        const payload = JSON.parse(rawBody || '{}')
        received.push(payload)
        if (payload.prompt_cache_key !== undefined) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'Unrecognized request argument: prompt_cache_key' } }))
          return
        }
        if (payload.stream_options !== undefined) {
          res.writeHead(422, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ detail: 'Extra inputs are not permitted: stream_options' }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"choices":[{"delta":{"content":"fallback ok"},"finish_reason":"stop"}]}\n\n')
        res.write('data: [DONE]\n\n')
        res.end()
      }
      const providers = mkProviders('openai')
      const r1 = await streamTurnWithTools({
        ref: 'p1::m1',
        sessionId: 'conv_cap',
        messages: [{ role: 'user', content: 'hi' }],
        providers,
      })
      assert.equal(r1.text, 'fallback ok')
      assert.equal(received.length, 3)
      assert.ok(received[0].prompt_cache_key)
      assert.equal(received[1].prompt_cache_key, undefined)
      assert.ok(received[1].stream_options)
      assert.equal(received[2].prompt_cache_key, undefined)
      assert.equal(received[2].stream_options, undefined)

      // Subsequent request omits both fields on its very first attempt
      const r2 = await streamTurnWithTools({
        ref: 'p1::m1',
        sessionId: 'conv_cap',
        messages: [{ role: 'user', content: 'again' }],
        providers,
      })
      assert.equal(r2.text, 'fallback ok')
      assert.equal(received.length, 4)
      assert.equal(received[3].prompt_cache_key, undefined)
      assert.equal(received[3].stream_options, undefined)

      // Unrelated 400 must NOT retry
      clearCacheFieldCapabilitiesForTest()
      received.length = 0
      handler = (_req, res) => {
        received.push('hit')
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'invalid model specified' } }))
      }
      await assert.rejects(
        () => streamTurnWithTools({
          ref: 'p1::m1',
          sessionId: 'conv_cap',
          messages: [{ role: 'user', content: 'bad' }],
          providers,
        }),
        /HTTP 400.*invalid model/,
      )
      assert.equal(received.length, 1)
    } finally {
      clearCacheFieldCapabilitiesForTest()
    }
  })

  it('automatically strips Anthropic cache_control on 400/422 rejection and honors AGY_SUPPLIER_ANTHROPIC_CACHE=0', async () => {
    const prevAnthCache = process.env.AGY_SUPPLIER_ANTHROPIC_CACHE
    const received = []
    clearCacheFieldCapabilitiesForTest()
    const hasCC = obj => JSON.stringify(obj).includes('"cache_control"')
    try {
      const anth = { protocol: 'anthropic', baseUrl: 'https://api.example/v1', apiKey: 'k', model: 'claude' }
      const tools = [{ name: 'read_file', description: 'read', parameters: { type: 'object' } }]
      const msgs = [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'reply' }, { role: 'user', content: 'next' }]
      process.env.AGY_SUPPLIER_ANTHROPIC_CACHE = '0'
      const optOutBody = buildRequestBody(anth, msgs, 'sys prompt', '')
      assert.equal(optOutBody.system, 'sys prompt')
      assert.equal(hasCC(optOutBody), false)
      const optOutTurn = buildTurnRequestBody(anth, msgs, 'sys prompt', '', tools, true)
      assert.equal(optOutTurn.system, 'sys prompt')
      assert.equal(hasCC(optOutTurn), false)
      delete process.env.AGY_SUPPLIER_ANTHROPIC_CACHE

      handler = (_req, res, rawBody) => {
        const payload = JSON.parse(rawBody || '{}')
        received.push(payload)
        if (hasCC(payload)) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'messages.0.content.0.cache_control: unsupported field' } }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n')
        res.write('data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"anth ok"}}\n\n')
        res.write('data: {"type":"content_block_stop","index":0}\n\n')
        res.end()
      }
      const providers = mkProviders('anthropic')
      const r1 = await streamTurnWithTools({
        ref: 'p1::m1',
        messages: msgs,
        system: 'sys prompt',
        tools,
        providers,
      })
      assert.equal(r1.text, 'anth ok')
      assert.equal(received.length, 2)
      assert.equal(hasCC(received[0]), true)
      assert.equal(received[1].system, 'sys prompt')
      assert.equal(hasCC(received[1]), false)

      // Subsequent call omits cache_control on the very first attempt
      const r2 = await streamTurnWithTools({
        ref: 'p1::m1',
        messages: msgs,
        system: 'sys prompt',
        tools,
        providers,
      })
      assert.equal(r2.text, 'anth ok')
      assert.equal(received.length, 3)
      assert.equal(received[2].system, 'sys prompt')
      assert.equal(hasCC(received[2]), false)
    } finally {
      clearCacheFieldCapabilitiesForTest()
      if (prevAnthCache === undefined) delete process.env.AGY_SUPPLIER_ANTHROPIC_CACHE
      else process.env.AGY_SUPPLIER_ANTHROPIC_CACHE = prevAnthCache
    }
  })

  it('preserves sessionAffinityHeader, promptCacheKey, and protocolHistory false flags through loadCatalog() and findModel()', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cache-flags-'))
    const shared = path.join(tmp, 'shared.json')
    const local = path.join(tmp, 'config.json')
    try {
      fs.writeFileSync(shared, JSON.stringify({
        providers: [{
          id: 'p1', name: 'Shared', protocol: 'openai',
          baseUrl: 'https://opencode.ai/inference/go/openai/v1', apiKey: 'k',
          models: ['m1'],
          sessionAffinityHeader: true,
          promptCacheKey: true,
          protocolHistory: true,
        }],
      }))
      fs.writeFileSync(local, JSON.stringify({
        providers: [{
          id: 'p1', name: 'Local', protocol: 'openai',
          baseUrl: 'https://opencode.ai/inference/go/openai/v1', apiKey: 'k',
          models: ['m1'],
          sessionAffinityHeader: false,
          promptCacheKey: false,
          protocolHistory: false,
        }],
      }))
      const catalog = loadCatalog({ localStore: local, sharedStore: shared })
      const model = findModel('p1::m1', catalog)
      assert.equal(model.sessionAffinityHeader, false)
      assert.equal(model.promptCacheKey, false)
      assert.equal(model.protocolHistory, false)

      const ep = endpointFor(model, { sessionId: 'conv_123' })
      assert.equal(ep.headers['x-session-id'], undefined)
      assert.match(ep.headers['x-opencode-session'], /^ses_[a-f0-9]{32}$/)
      assert.equal(buildRequestBody(model, [{ role: 'user', content: 'hi' }], 'sys', '', { sessionId: 'conv_123' }).prompt_cache_key, undefined)
      assert.equal(buildTurnRequestBody(model, [{ role: 'user', content: 'hi' }], 'sys', '', [], true, { sessionId: 'conv_123' }).prompt_cache_key, undefined)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('concatenates chunked Anthropic signature_delta onto thinking blocks in streamTurnWithTools', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}\n\n')
      res.write('data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"step 1"}}\n\n')
      res.write('data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_part_1_"}}\n\n')
      res.write('data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"part_2"}}\n\n')
      res.write('data: {"type":"content_block_stop","index":0}\n\n')
      res.write('data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n')
      res.write('data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"final"}}\n\n')
      res.write('data: {"type":"content_block_stop","index":1}\n\n')
      res.end()
    }
    const res = await streamTurnWithTools({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('anthropic'),
    })
    assert.equal(res.text, 'final')
    assert.equal(res.rawContent[0].type, 'thinking')
    assert.equal(res.rawContent[0].thinking, 'step 1')
    assert.equal(res.rawContent[0].signature, 'sig_part_1_part_2')
  })

  it('does not overwrite positive cache/input usage fields with trailing zeros when merging SSE chunks', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"type":"message_start","message":{"usage":{"input_tokens":1200,"cache_read_input_tokens":900,"cache_creation_input_tokens":300}}}\n\n')
      res.write('data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n')
      res.write('data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n')
      res.write('data: {"type":"content_block_stop","index":0}\n\n')
      res.write('data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":0,"output_tokens":45,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}\n\n')
      res.end()
    }
    let lastUsage = null
    const res = await streamTurnWithTools({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('anthropic'),
      onUsage: u => { lastUsage = u },
    })
    assert.equal(res.text, 'ok')
    assert.deepEqual(res.usage, {
      inputTokens: 1200,
      cacheReadInputTokens: 900,
      cacheCreationInputTokens: 300,
      outputTokens: 45,
    })
    assert.deepEqual(lastUsage, res.usage)
  })
})

it('scopes OpenCode Go sessions to generation endpoints and conversations (#22)', () => {
  const provider = { protocol: 'openai', baseUrl: 'https://opencode.ai/inference/go/openai/v1', apiKey: 'mock', model: 'm' }
  const session = (p, sessionId, build = endpointFor) => build(p, { sessionId }).headers['x-opencode-session']
  const id = session(provider, 'convA')
  assert.match(id, /^ses_[a-f0-9]{32}$/)
  assert.equal(session(provider, 'convA', nonStreamingEndpointFor), id)
  assert.notEqual(session(provider, 'convB'), id)
  assert.notEqual(session(provider), session(provider))
  for (const protocol of ['openai-responses', 'anthropic', 'gemini']) {
    const p = { ...provider, baseUrl: 'https://opencode.ai/zen/go', protocol }
    assert.equal(session(p, 'convA'), id)
    assert.equal(session(p, 'convA', nonStreamingEndpointFor), id)
  }
  for (const baseUrl of ['https://opencode.ai/zen/v1', 'https://opencode.ai/inference/gopher',
    'https://example.com/inference/go', 'http://opencode.ai/zen/go', 'https://opencode.ai.example.org/zen/go']) {
    assert.equal(session({ ...provider, baseUrl }, 'convA'), undefined)
  }
})
