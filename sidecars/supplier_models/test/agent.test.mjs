import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { clearMemorySessionsForTest, compactProtocolToolOutputs, continueSupplierAgent, createAgentSession, getAgentSession, listAgentSessions, measureEffectiveProtocolChars, runSupplierAgent, truncateToolOutput } from '../agent.mjs'
import { buildSafeEnv, checkCommandPolicy, createToolExecutor, resolveSafePath } from '../agent_tools.mjs'
import { loadActiveWorkspace, readHostPermissions, resolveEffectivePermissions, saveActiveWorkspace, saveMixConfig } from '../mix_settings.mjs'
import { resolveModelRef } from '../provider.mjs'

let server
let baseUrl = ''
const protocolTurns = new Map()

before(async () => {
  server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}')
      const url = req.url || ''
      const key = `${url}:${parsed.model || 'gem'}`
      const n = (protocolTurns.get(key) || 0) + 1
      protocolTurns.set(key, n)

      res.writeHead(200, { 'content-type': 'application/json' })

      if (url.endsWith('/chat/completions')) {
        if (parsed.model === 'truncated-tool') {
          res.end(JSON.stringify({
            choices: [{
              finish_reason: 'length',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'tc_trunc', type: 'function', function: { name: 'write_file', arguments: '{"path":"app.js","content":"' } }],
              },
            }],
          }))
          return
        }
        if (parsed.model === 'malformed-tool') {
          if (n === 1) {
            res.end(JSON.stringify({
              choices: [{
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [{ id: 'tc_bad', type: 'function', function: { name: 'read_file', arguments: '{"path":' } }],
                },
              }],
            }))
            return
          }
          const lastToolOut = parsed.messages?.at(-1)?.content || ''
          res.end(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant',
                content: `Recovered: ${lastToolOut.includes('invalid or truncated JSON') ? 'YES' : 'NO'}`,
              },
            }],
          }))
          return
        }
        if (parsed.model === 'loop-forever') {
          res.end(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: `tc_${n}`, type: 'function', function: { name: 'list_dir', arguments: '{}' } }],
              },
            }],
          }))
          return
        }
        // Check if this is a continued turn (last user message asks for follow-up)
        const lastMsg = parsed.messages?.at(-1)
        if (lastMsg?.role === 'user' && String(lastMsg.content).includes('follow-up check')) {
          res.end(JSON.stringify({
            choices: [{ message: { role: 'assistant', content: `Continued OK; historyLen=${parsed.messages.length}` } }],
          }))
          return
        }
        if (n === 1) {
          res.end(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: 'c1', type: 'function', function: { name: 'list_dir', arguments: '{}' } },
                  { id: 'c2', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'app.js' }) } },
                ],
              },
            }],
          }))
          return
        }
        if (n === 2) {
          res.end(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: 'c3', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'app.js', target: 'world', replacement: 'supplier' }) } },
                  { id: 'c4', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'node -e "console.log(require(\'./app.js\').greet())"' }) } },
                ],
              },
            }],
          }))
          return
        }
        const toolOut = parsed.messages?.at(-1)?.content || ''
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: `<think>verified command output</think>Done OpenAI: ${toolOut.includes('hello supplier') ? 'VERIFIED' : 'MISSING'}`,
            },
          }],
        }))
        return
      }

      if (url.endsWith('/responses')) {
        if (n === 1) {
          res.end(JSON.stringify({
            output: [
              { type: 'reasoning', summary: [{ type: 'summary_text', text: 'inspecting workspace' }] },
              { type: 'function_call', call_id: 'rc1', name: 'search_files', arguments: JSON.stringify({ query: 'supplier' }) },
            ],
          }))
          return
        }
        if (n === 2) {
          res.end(JSON.stringify({
            output: [
              { type: 'function_call', call_id: 'rc2', name: 'edit_file', arguments: JSON.stringify({ path: 'app.js', target: 'supplier', replacement: 'responses' }) },
            ],
          }))
          return
        }
        res.end(JSON.stringify({
          output_text: 'Done Responses',
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'Done Responses' }] }],
        }))
        return
      }

      if (url.endsWith('/v1/messages')) {
        if (n === 1) {
          res.end(JSON.stringify({
            content: [
              { type: 'thinking', thinking: 'claude inspecting' },
              { type: 'tool_use', id: 'tu1', name: 'read_file', input: { path: 'app.js' } },
            ],
          }))
          return
        }
        if (n === 2) {
          res.end(JSON.stringify({
            content: [
              { type: 'tool_use', id: 'tu2', name: 'write_file', input: { path: 'note.txt', content: 'from anthropic' } },
            ],
          }))
          return
        }
        res.end(JSON.stringify({
          content: [{ type: 'text', text: 'Done Anthropic' }],
        }))
        return
      }

      if (/:(?:stream)?generateContent/i.test(url)) {
        if (n === 1) {
          res.end(JSON.stringify({
            candidates: [{
              content: {
                parts: [
                  { thought: true, text: 'gem planning' },
                  { functionCall: { name: 'read_file', args: { path: 'app.js' } } },
                ],
              },
            }],
          }))
          return
        }
        res.end(JSON.stringify({
          candidates: [{
            content: {
              parts: [{ text: 'Done Gemini' }],
            },
          }],
        }))
        return
      }

      res.writeHead(404); res.end('unknown')
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  await new Promise(resolve => server.close(resolve))
})

describe('agent_tools.mjs path sandboxing and permission modes', () => {
  it('blocks ../ traversal, external absolute paths, and directory junction escapes', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-safe-'))
    const work = path.join(tmp, 'workspace')
    const outside = path.join(tmp, 'outside')
    fs.mkdirSync(work)
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope')

    assert.throws(() => resolveSafePath(work, '../outside/secret.txt'), /路径越界/)
    assert.throws(() => resolveSafePath(work, outside), /路径越界/)

    const linkPath = path.join(work, 'escape-link')
    try {
      fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
      assert.throws(() => resolveSafePath(work, 'escape-link/secret.txt'), /路径越界/)
    } catch {
      // Skip symlink check only if platform denies link creation
    }

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('enforces read_only and workspace_write tool permissions strictly', async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-perm-'))
    fs.writeFileSync(path.join(work, 'a.txt'), 'hello')

    const ro = createToolExecutor({ cwd: work, mode: 'read_only', allowCommands: true })
    assert.deepEqual(ro.definitions.map(d => d.name), ['web_search', 'web_fetch', 'list_dir', 'find_files', 'search_files', 'read_file'])
    const wDenied = await ro.execute('write_file', { path: 'b.txt', content: 'x' })
    assert.equal(wDenied.ok, false)
    assert.match(wDenied.output, /Permission denied/)
    const cDenied = await ro.execute('run_command', { command: 'echo hi' })
    assert.equal(cDenied.ok, false)

    const ww = createToolExecutor({ cwd: work, mode: 'workspace_write', allowCommands: false })
    assert.deepEqual(ww.definitions.map(d => d.name), ['web_search', 'web_fetch', 'list_dir', 'find_files', 'search_files', 'read_file', 'write_file', 'edit_file', 'delete_file'])
    assert.equal((await ww.execute('write_file', { path: 'sub/b.txt', content: 'ok' })).ok, true)
    const found = await ww.execute('find_files', { pattern: '*.txt' })
    assert.equal(found.ok, true)
    assert.match(found.output, /sub\/b\.txt/)
    assert.equal((await ww.execute('delete_file', { path: 'sub/b.txt' })).ok, true)
    assert.equal((await ww.execute('run_command', { command: 'echo hi' })).ok, false)
    assert.deepEqual(ww.getModifiedFiles(), ['sub/b.txt'])

    const bigFile = path.join(work, 'huge.log')
    fs.writeFileSync(bigFile, Buffer.alloc(5 * 1024 * 1024 + 10, 65))
    const bigRes = await ww.execute('read_file', { path: 'huge.log' })
    assert.equal(bigRes.ok, false)
    assert.match(bigRes.output, /文件过大/)

    fs.rmSync(work, { recursive: true, force: true })
  })

  it('allows scratch workspace paths & && chained commands on Windows while protecting internal plugin_data/config', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sec-'))
    const work = path.join(tmp, 'work')
    const audit = path.join(tmp, 'audit.jsonl')
    fs.mkdirSync(work)
    fs.writeFileSync(path.join(work, 'demo.txt'), 'line1\nold line\nline3\n')

    assert.equal(checkCommandPolicy('cd "C:\\Users\\dev\\.gemini\\antigravity\\scratch\\omni3d-studio" && python -V').allowed, true)
    assert.equal(checkCommandPolicy('git push --force origin main').allowed, false)
    assert.equal(checkCommandPolicy('cat ~/.gemini/antigravity/plugin_data/agy-powertools/ai-providers.json').allowed, false)
    assert.equal(checkCommandPolicy('cat ~/.gemini/config/plugins/agy-supplier-models/plugin.json').allowed, false)
    assert.equal(checkCommandPolicy('powershell -EncodedCommand ZQBjAGgAbwAgADEAMgAzAA==').allowed, false)
    assert.equal(checkCommandPolicy('rm -rf /').allowed, false)
    assert.equal(checkCommandPolicy('node -v').allowed, true)

    const exec = createToolExecutor({ cwd: work, mode: 'workspace_write', allowCommands: true, auditLog: audit })
    const chained = await exec.execute('run_command', { command: 'node -e "console.log(1)" && node -e "console.log(2)"' })
    assert.equal(chained.ok, true)
    assert.match(chained.output, /1[\s\S]*2/)

    // Web-only executor without cwd
    const webOnly = createToolExecutor({ cwd: '', allowWeb: true })
    assert.deepEqual(webOnly.definitions.map(d => d.name), ['web_search', 'web_fetch'])
    const noWs = await webOnly.execute('read_file', { path: 'demo.txt' })
    assert.equal(noWs.ok, false)
    assert.match(noWs.output, /未关联本地工作区/)

    const scrubbed = buildSafeEnv({ PATH: '/bin', OPENAI_API_KEY: 'sk-123', ANTIGRAVITY_CSRF_TOKEN: 'tok', MY_VAR: 'keep' })
    assert.equal(scrubbed.MY_VAR, 'keep')
    assert.equal('OPENAI_API_KEY' in scrubbed, false)
    assert.equal('ANTIGRAVITY_CSRF_TOKEN' in scrubbed, false)

    const blocked = await exec.execute('run_command', { command: 'git reset --hard HEAD' })
    assert.equal(blocked.ok, false)
    assert.match(blocked.output, /safety policy/i)

    await exec.execute('edit_file', { path: 'demo.txt', target: 'old line', replacement: 'new line' })
    const diffs = exec.getFileDiffs()
    assert.equal(diffs.length, 1)
    assert.equal(diffs[0].path, 'demo.txt')
    assert.match(diffs[0].preview, /- old line/)
    assert.match(diffs[0].preview, /\+ new line/)

    const prevToken = process.env.TEST_SECRET_TOKEN
    process.env.TEST_SECRET_TOKEN = 'must-not-leak'
    const envCheck = await exec.execute('run_command', { command: 'node -e "console.log(Boolean(process.env.TEST_SECRET_TOKEN))"' })
    if (prevToken === undefined) delete process.env.TEST_SECRET_TOKEN
    else process.env.TEST_SECRET_TOKEN = prevToken
    assert.equal(envCheck.ok, true)
    assert.match(envCheck.output, /false/)

    const auditLines = fs.readFileSync(audit, 'utf8').trim().split(/\r?\n/).map(JSON.parse)
    assert.equal(auditLines.length, 3)
    assert.equal(auditLines[0].allowed, true)
    assert.equal(auditLines[1].allowed, false)
    assert.equal(auditLines[2].allowed, true)

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('supports Turbo allowExternalPaths across host folders while blocking sensitive credential stores', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-turbo-'))
    const work = path.join(tmp, 'ws')
    const outsideDir = path.join(tmp, 'outside')
    const hostCfg = path.join(tmp, 'host-config.json')
    const activeWsStore = path.join(tmp, 'active-ws.json')
    fs.mkdirSync(work)
    fs.mkdirSync(outsideDir)
    fs.writeFileSync(path.join(outsideDir, 'ext.txt'), 'external hello')
    fs.writeFileSync(hostCfg, JSON.stringify({
      userSettings: {
        permissionPreset: 'AGENT_PERMISSION_PRESET_TURBO',
        nonWorkspaceFileAccessPolicy: 'AGENT_SETTING_POLICY_ALLOW',
      },
    }))

    const host = readHostPermissions(hostCfg)
    assert.equal(host.isTurbo, true)
    assert.equal(host.allowExternalPaths, true)

    const effDefault = resolveEffectivePermissions({}, { hostConfigPath: hostCfg })
    assert.equal(effDefault.allowExternalPaths, true)
    const effRoles = resolveEffectivePermissions({ followHostPermissions: false, orchestratorPlanner: 'p1::m1', orchestratorExecutor: 'p2::m2', orchestratorExecutorReasoning: 'high' }, { hostConfigPath: hostCfg })
    assert.equal(effRoles.allowExternalPaths, false)
    assert.equal(effRoles.planner, 'p1::m1')
    assert.equal(effRoles.executor, 'p2::m2')
    assert.equal(effRoles.executorReasoning, 'high')

    saveActiveWorkspace(work, activeWsStore)
    assert.equal(loadActiveWorkspace(activeWsStore), work)

    const extExec = createToolExecutor({ cwd: work, mode: 'workspace_write', allowExternalPaths: true })
    const readOut = await extExec.execute('read_file', { path: path.join(outsideDir, 'ext.txt') })
    assert.equal(readOut.ok, true)
    assert.match(readOut.output, /external hello/)

    const writeOut = await extExec.execute('write_file', { path: path.join(outsideDir, 'created.txt'), content: 'written' })
    assert.equal(writeOut.ok, true)
    assert.equal(fs.readFileSync(path.join(outsideDir, 'created.txt'), 'utf8'), 'written')

    const noWsExt = createToolExecutor({ cwd: '', mode: 'workspace_write', allowExternalPaths: true })
    assert.equal(noWsExt.hasLocalTools, true)
    const readNoWs = await noWsExt.execute('read_file', { path: path.join(outsideDir, 'ext.txt') })
    assert.equal(readNoWs.ok, true)

    // Still blocks sensitive credential paths even with allowExternalPaths=true
    assert.throws(() => resolveSafePath(work, 'C:\\Users\\dev\\.gemini\\antigravity\\plugin_data\\agy-powertools\\ai-providers.json', { allowExternalPaths: true }), /安全策略拦截/)
    assert.throws(() => resolveSafePath(work, 'C:\\Users\\dev\\.ssh\\id_rsa', { allowExternalPaths: true }), /安全策略拦截/)

    fs.rmSync(tmp, { recursive: true, force: true })
  })
})

describe('provider.mjs resolveModelRef and agent.mjs 4-protocol tool loops', () => {
  it('resolves exact ref and unambiguous short model name, rejecting ambiguous ones', () => {
    const providers = [
      { id: 'p1', name: 'WB', protocol: 'openai', baseUrl: `${baseUrl}/v1`, apiKey: 'k1', models: ['shared', 'unique-a'] },
      { id: 'p2', name: 'BD', protocol: 'openai', baseUrl: `${baseUrl}/v1`, apiKey: 'k2', models: ['shared'] },
    ]
    assert.equal(resolveModelRef('unique-a', providers).model, 'unique-a')
    assert.equal(resolveModelRef('BD / shared', providers).id, 'p2')
    assert.throws(() => resolveModelRef('shared', providers), /ambiguous/)
    assert.throws(() => resolveModelRef('missing', providers), /not found/)
  })

  it('runs multi-turn tool loop across OpenAI (with edit + run_command + continue), Responses, Anthropic, and Gemini', async () => {
    protocolTurns.clear()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-loop-'))
    const work = path.join(tmp, 'work')
    const sessionsDir = path.join(tmp, 'sessions')
    const healthStore = path.join(tmp, 'health.json')
    const auditLog = path.join(tmp, 'audit.jsonl')
    fs.mkdirSync(work)
    fs.writeFileSync(path.join(work, 'app.js'), 'exports.greet = () => "hello world";\n')

    const providers = [
      { id: 'oai', name: 'OAI', protocol: 'openai', baseUrl: `${baseUrl}/v1`, apiKey: 'sk-1', models: ['m-oai', 'loop-forever', 'truncated-tool', 'malformed-tool'] },
      { id: 'resp', name: 'Resp', protocol: 'openai-responses', baseUrl: `${baseUrl}/v1`, apiKey: 'sk-2', models: ['m-resp'] },
      { id: 'anth', name: 'Anth', protocol: 'anthropic', baseUrl: `${baseUrl}`, apiKey: 'sk-3', models: ['m-anth'] },
      { id: 'gem', name: 'Gem', protocol: 'gemini', baseUrl: `${baseUrl}/v1beta`, apiKey: 'sk-4', models: ['m-gem'] },
    ]

    // 1. OpenAI: list_dir + read_file -> edit_file + run_command -> final answer (slim reasoning by default)
    const oaiRes = await runSupplierAgent({
      ref: 'oai::m-oai',
      task: 'Inspect app.js, change world to supplier, and run node verification.',
      cwd: work,
      mode: 'workspace_write',
      allowCommands: true,
      includeReasoning: true,
      providers,
      sessionsDir,
      healthStore,
      auditLog,
    })
    assert.equal(oaiRes.status, 'completed')
    assert.match(oaiRes.answer, /Done OpenAI: VERIFIED/)
    assert.equal(oaiRes.reasoning, 'verified command output')
    assert.deepEqual(oaiRes.filesModified, ['app.js'])
    assert.equal(oaiRes.fileDiffs.length, 1)
    assert.equal(oaiRes.toolTrace.length, 4)
    assert.match(fs.readFileSync(path.join(work, 'app.js'), 'utf8'), /hello supplier/)

    // Clear in-memory sessions to verify disk hydration on continue & status!
    clearMemorySessionsForTest()
    const hydratedStatus = getAgentSession(oaiRes.sessionId, { sessionsDir })
    assert.equal(hydratedStatus.sessionId, oaiRes.sessionId)
    assert.deepEqual(hydratedStatus.filesModified, ['app.js'])
    assert.equal(listAgentSessions({ sessionsDir }).length, 1)

    const contRes = await continueSupplierAgent({
      sessionId: oaiRes.sessionId,
      prompt: 'follow-up check please',
      providers,
      sessionsDir,
      healthStore,
      auditLog,
    })
    assert.equal(contRes.status, 'completed')
    assert.match(contRes.answer, /Continued OK/)
    assert.equal(getAgentSession(oaiRes.sessionId, { sessionsDir }).status, 'completed')

    // 2. OpenAI Responses: search_files -> edit_file -> Done
    const respRes = await runSupplierAgent({
      ref: 'resp::m-resp',
      task: 'Search and edit app.js',
      cwd: work,
      mode: 'workspace_write',
      includeReasoning: true,
      providers,
      sessionsDir,
      healthStore,
      auditLog,
    })
    assert.equal(respRes.status, 'completed')
    assert.equal(respRes.answer, 'Done Responses')
    assert.equal(respRes.reasoning, 'inspecting workspace')
    assert.match(fs.readFileSync(path.join(work, 'app.js'), 'utf8'), /hello responses/)

    // 3. Anthropic: read_file -> write_file -> Done
    const anthRes = await runSupplierAgent({
      ref: 'anth::m-anth',
      task: 'Read app.js and write note.txt',
      cwd: work,
      mode: 'workspace_write',
      includeReasoning: true,
      providers,
      sessionsDir,
      healthStore,
      auditLog,
    })
    assert.equal(anthRes.status, 'completed')
    assert.equal(anthRes.answer, 'Done Anthropic')
    assert.equal(anthRes.reasoning, 'claude inspecting')
    assert.equal(fs.readFileSync(path.join(work, 'note.txt'), 'utf8'), 'from anthropic')

    // 4. Gemini: read_file -> Done (test default slim includeReasoning: false)
    const gemRes = await runSupplierAgent({
      ref: 'gem::m-gem',
      task: 'Read app.js',
      cwd: work,
      mode: 'read_only',
      providers,
      sessionsDir,
      healthStore,
      auditLog,
    })
    assert.equal(gemRes.status, 'completed')
    assert.equal(gemRes.answer, 'Done Gemini')
    assert.equal('reasoning' in gemRes, false)
    assert.ok(gemRes.reasoningChars > 0)

    // 5. maxTurns cap
    const maxRes = await runSupplierAgent({
      ref: 'oai::loop-forever',
      task: 'Loop',
      cwd: work,
      maxTurns: 2,
      providers,
      sessionsDir,
      healthStore,
      auditLog,
    })
    assert.equal(maxRes.status, 'max_turns')
    assert.equal(maxRes.turns, 2)
    assert.equal(maxRes.toolTrace.length, 2)

    // 6. Rejects length-truncated tool calls and recovers from malformed JSON arguments
    await assert.rejects(
      runSupplierAgent({
        ref: 'oai::truncated-tool',
        task: 'Trigger truncated tool call',
        cwd: work,
        mode: 'workspace_write',
        providers,
        sessionsDir,
        healthStore,
        auditLog,
      }),
      /长度限制/,
    )

    const malformedRes = await runSupplierAgent({
      ref: 'oai::malformed-tool',
      task: 'Trigger malformed JSON tool arguments',
      cwd: work,
      providers,
      sessionsDir,
      healthStore,
      auditLog,
    })
    assert.equal(malformedRes.status, 'completed')
    assert.equal(malformedRes.answer, 'Recovered: YES')

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('inherits orchestratorExecutorReasoning in createAgentSession unless explicit reasoning is given', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-exec-effort-'))
    const mixStore = path.join(tmp, 'mix.json')
    const sessDir = path.join(tmp, 'sessions')
    const prevStore = process.env.AGY_SUPPLIER_MIX_STORE
    const prevSessDir = process.env.AGY_SUPPLIER_SESSIONS_DIR
    process.env.AGY_SUPPLIER_MIX_STORE = mixStore
    process.env.AGY_SUPPLIER_SESSIONS_DIR = sessDir
    try {
      saveMixConfig({ orchestratorExecutor: 'oai::m-exec', orchestratorExecutorReasoning: 'xhigh' }, mixStore, { rulePath: path.join(tmp, 'AGENTS.md') })
      const providers = [
        { id: 'oai', name: 'OAI', protocol: 'openai', baseUrl: baseUrl, apiKey: 'k', models: ['m-exec', 'm-other'] },
      ]
      const sInherited = await createAgentSession({ ref: 'oai::m-exec', task: 'check', cwd: tmp, providers })
      assert.equal(sInherited.reasoning, 'xhigh')

      const sExplicit = await createAgentSession({ ref: 'oai::m-exec', task: 'check', cwd: tmp, reasoning: 'low', providers })
      assert.equal(sExplicit.reasoning, 'low')

      const sOther = await createAgentSession({ ref: 'oai::m-other', task: 'check', cwd: tmp, providers })
      assert.equal(sOther.reasoning, '')
    } finally {
      clearMemorySessionsForTest()
      if (prevStore === undefined) delete process.env.AGY_SUPPLIER_MIX_STORE
      else process.env.AGY_SUPPLIER_MIX_STORE = prevStore
      if (prevSessDir === undefined) delete process.env.AGY_SUPPLIER_SESSIONS_DIR
      else process.env.AGY_SUPPLIER_SESSIONS_DIR = prevSessDir
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('truncates oversized tool outputs preserving head/tail and compacts with hysteresis watermarks', () => {
    assert.equal(truncateToolOutput('short text', 100), 'short text')
    const big = 'HEAD_' + 'A'.repeat(200) + '_MIDDLE_' + 'B'.repeat(200) + '_TAIL'
    const trunc = truncateToolOutput(big, 160)
    assert.ok(trunc.length <= 160)
    assert.ok(trunc.startsWith('HEAD_'))
    assert.ok(trunc.endsWith('_TAIL'))
    assert.match(trunc, /\[Tool output truncated at write time; original length: \d+ characters\]/)
    assert.ok(truncateToolOutput(big, 20).length <= 20)

    const mkMsgs = () => [
      { role: 'user', content: 'start' },
      ...Array.from({ length: 6 }, (_, i) => ({
        role: 'tool',
        tool_call_id: `tc_${i}`,
        content: `SLOT_${i}_` + 'x'.repeat(1000),
      })),
    ]
    const untouched = mkMsgs()
    assert.equal(compactProtocolToolOutputs('openai', untouched, { highWatermarkChars: 100_000, lowWatermarkChars: 50_000, keepRecent: 2, maxStaleChars: 200 }), 0)

    const msgs = mkMsgs()
    const totalBefore = JSON.stringify(msgs).length
    const compacted = compactProtocolToolOutputs('openai', msgs, {
      highWatermarkChars: totalBefore - 1,
      lowWatermarkChars: totalBefore - 1500,
      keepRecent: 2,
      maxStaleChars: 200,
    })
    assert.ok(compacted > 0 && compacted < 4, `expected hysteresis early-stop, got ${compacted}`)
    assert.match(msgs[1].content, /Earlier tool output truncated/)
    assert.ok(msgs.at(-1).content.startsWith('SLOT_5_'))
    assert.ok(msgs.at(-2).content.startsWith('SLOT_4_'))
    assert.ok(JSON.stringify(msgs).length <= totalBefore - 1500)
  })

  it('ignores reasoning.encrypted_content when measuring size, enforces batch reclaim threshold, and compacts on continuation turn 1', async () => {
    const bigEncrypted = 'ENC_'.repeat(100_000)
    const respMsgs = [
      { role: 'user', content: 'analyze' },
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 's' }], encrypted_content: bigEncrypted },
      { type: 'function_call_output', call_id: 'c1', output: 'A'.repeat(2000) },
      { type: 'function_call_output', call_id: 'c2', output: 'B'.repeat(2000) },
    ]
    const eff = measureEffectiveProtocolChars(respMsgs)
    assert.ok(eff < 10_000, `expected encrypted_content excluded, got ${eff}`)
    assert.equal(compactProtocolToolOutputs('openai-responses', respMsgs, { keepRecent: 1, maxStaleChars: 200 }), 0)
    assert.equal(respMsgs[1].encrypted_content, bigEncrypted)

    // When non-reclaimable baseline exceeds high watermark, small reclaimable tails do not thrash prefix every turn
    const baselineMsgs = [
      { role: 'user', content: 'BASE_'.repeat(2000) },
      { role: 'tool', tool_call_id: 't1', content: 'S'.repeat(1200) },
      { role: 'tool', tool_call_id: 't2', content: 'R'.repeat(1000) },
    ]
    assert.equal(compactProtocolToolOutputs('openai', baselineMsgs, {
      highWatermarkChars: 5000,
      lowWatermarkChars: 2000, // minBatchReclaimChars = 1500
      keepRecent: 1,
      maxStaleChars: 200,
    }), 0)
    assert.equal(baselineMsgs[1].content.length, 1200)

    // Once reclaimable chars reach the batch threshold (>= 1500), compaction runs in a batch
    baselineMsgs.splice(2, 0, { role: 'tool', tool_call_id: 't1b', content: 'T'.repeat(1200) })
    const batchCompacted = compactProtocolToolOutputs('openai', baselineMsgs, {
      highWatermarkChars: 5000,
      lowWatermarkChars: 2000,
      keepRecent: 1,
      maxStaleChars: 200,
    })
    assert.equal(batchCompacted, 2)
    assert.match(baselineMsgs[1].content, /Earlier tool output truncated/)
    assert.match(baselineMsgs[2].content, /Earlier tool output truncated/)

    // continueSupplierAgent compacts an oversized persisted history on turn 1 of continuation
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cont-compact-'))
    const sessionsDir = path.join(tmp, 'sessions')
    const healthStore = path.join(tmp, 'health.json')
    const auditLog = path.join(tmp, 'audit.jsonl')
    fs.mkdirSync(sessionsDir, { recursive: true })
    try {
      const sid = 'sa_cont_compact'
      const oversizedHistory = [
        { role: 'user', content: 'initial task' },
        ...Array.from({ length: 28 }, (_, i) => [
          { role: 'assistant', content: null, tool_calls: [{ id: `tc_${i}`, type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: `tc_${i}`, content: `OLD_${i}_` + 'x'.repeat(11_000) },
        ]).flat(),
        { role: 'assistant', content: 'done first round' },
      ]
      fs.writeFileSync(path.join(sessionsDir, `${sid}.json`), JSON.stringify({
        id: sid,
        ref: 'oai::follow-up',
        providerId: 'oai',
        model: 'follow-up',
        protocol: 'openai',
        cwd: tmp,
        mode: 'read_only',
        allowCommands: false,
        allowWeb: false,
        allowExternalPaths: false,
        system: 'sys',
        reasoning: '',
        status: 'completed',
        protocolMessages: oversizedHistory,
        toolTrace: [],
        filesModified: [],
        fileDiffs: [],
        updatedAt: Date.now(),
      }))
      const providers = [{ id: 'oai', name: 'OAI', protocol: 'openai', baseUrl, apiKey: 'k', models: ['follow-up'] }]
      const contRes = await continueSupplierAgent({
        sessionId: sid,
        prompt: 'follow-up check',
        providers,
        sessionsDir,
        healthStore,
        auditLog,
      })
      assert.equal(contRes.status, 'completed')
      const persisted = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${sid}.json`), 'utf8'))
      const firstTool = persisted.protocolMessages.find(m => m.role === 'tool')
      assert.match(firstTool.content, /Earlier tool output truncated/)
    } finally {
      clearMemorySessionsForTest()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
