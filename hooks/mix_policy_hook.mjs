import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildMixPolicyMessage, loadMixConfig } from '../sidecars/supplier_models/mix_settings.mjs'
import { loadCatalog } from '../sidecars/supplier_models/provider.mjs'

function hookStatePath() {
  return process.env.AGY_SUPPLIER_HOOK_STATE
    || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-supplier-models', 'hook-state.json')
}

function readHookState(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  } catch {
    return {}
  }
}

function writeHookState(file, stateObj) {
  const entries = Object.entries(stateObj)
    .sort((a, b) => (b[1]?.ts || 0) - (a[1]?.ts || 0))
    .slice(0, 50)
  const pruned = Object.fromEntries(entries)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  const payload = JSON.stringify(pruned, null, 2)
  try {
    writeFileSync(tmp, payload, 'utf8')
    renameSync(tmp, file)
  } catch {
    try { unlinkSync(tmp) } catch {}
    writeFileSync(file, payload, 'utf8')
  }
}

async function readStdinText() {
  return new Promise(resolve => {
    let data = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => { data += chunk })
    process.stdin.on('end', () => resolve(data))
    process.stdin.on('error', () => resolve(data))
  })
}

async function main() {
  let raw = ''
  try {
    raw = await readStdinText()
  } catch {
    process.stdout.write('{}')
    return
  }
  let input = {}
  try {
    input = raw.trim() ? JSON.parse(raw) : {}
  } catch {
    process.stdout.write('{}')
    return
  }

  const convId = String(input?.conversationId || 'default')
  const mix = loadMixConfig()
  const catalog = loadCatalog()
  const active = Boolean(mix.blindReviewMix || mix.swarmMix)
  const sig = active
    ? JSON.stringify({
      b: mix.blindReviewMix,
      s: mix.swarmMix,
      bp: mix.blindReviewPreferred || [],
      sp: mix.swarmPreferred || [],
      ex: mix.excludeFromAutoMix || [],
      m: catalog.map(p => `${p.id}:${p.models.join(',')}`),
    })
    : 'off'

  const stateFile = hookStatePath()
  const allState = readHookState(stateFile)
  const prev = allState[convId]

  if (!active && (!prev || !prev.active)) {
    process.stdout.write('{}')
    return
  }
  if (prev && prev.sig === sig) {
    process.stdout.write('{}')
    return
  }

  if (active) {
    const policyText = buildMixPolicyMessage(mix, catalog)
    allState[convId] = { sig, active: true, ts: Date.now() }
    writeHookState(stateFile, allState)
    process.stdout.write(JSON.stringify({
      injectSteps: [{ systemMessage: { systemMessage: policyText } }],
    }))
    return
  }

  allState[convId] = { sig: 'off', active: false, ts: Date.now() }
  writeHookState(stateFile, allState)
  process.stdout.write(JSON.stringify({
    injectSteps: [{
      systemMessage: {
        systemMessage: '[供应商混合协作开关更新] 用户已关闭第三方模型混合协作开关（多模型并发盲评混合第三方：关闭；蜂群模式混合启用第三方：关闭）。后续请恢复仅使用原生模型，除非用户明确点名调用第三方模型。',
      },
    }],
  }))
}

main().catch(() => {
  process.stdout.write('{}')
})
