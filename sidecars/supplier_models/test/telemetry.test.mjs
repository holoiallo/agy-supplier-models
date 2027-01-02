import assert from 'node:assert/strict'
import { test } from 'node:test'
import { meterRequest, usageOf } from '../telemetry.mjs'

test('provider adapters use numeric counts only, including cached input and thinking', () => {
  assert.deepEqual(usageOf({usage:{prompt_tokens:20,completion_tokens:5}}), {input:20,output:5})
  assert.deepEqual(usageOf({message:{usage:{input_tokens:20,cache_read_input_tokens:30}}}), {input:50,cached:30})
  assert.deepEqual(usageOf({usageMetadata:{promptTokenCount:4,candidatesTokenCount:3,thoughtsTokenCount:5}}), {input:4,output:8,thinking:5})
  assert.deepEqual(usageOf({usage:{prompt_tokens:'invalid',output_tokens:-1}}), {})
})

test('live estimate replaced by final usage; tool waits excluded from both request clocks', async () => {
  let now = 0
  const samples = []
  const run = meterRequest(async o => {
    now += 500; o.onReasoning('first'); now += 1000; o.onDelta('answer')
    o.onUsage({input:512,output:64})
  }, (m, final) => samples.push({m,final}), () => now)
  await run({messages:[]}); now += 120000; await run({messages:[]})
  assert.equal(samples[0].m.estimated,true)
  const finals = samples.filter(s=>s.final)
  assert.equal(finals.length,2)
  for (const [i, {m}] of finals.entries()) assert.deepEqual(m,{timestampMs:i*121500,streamingMs:1000,input:512,output:64,ttft:500,generation:1000,elapsed:1500,tps:64,estimated:false,speedEstimated:false})
})

test('split input without double counting cache and never publish prompt text', async () => {
  for (const cached of [undefined, 0, 800, 1200]) {
    let sample
    await meterRequest(async o => {
      o.onRequest({ instructions: 'private\n<rules>private</rules><skills>x</skills><plugins>x</plugins><subagents>x</subagents>',
        input: [{role:'user',content:'private'}, {type:'function_call_output',output:'private'}],
        tools: [{name:'read_file',description:'private'}, {function:{name:'mcp__test__list'}}] })
      o.onUsage(usageOf({response:{usage:{input_tokens:1000,output_tokens:37,input_tokens_details:{cached_tokens:cached}}}}))
    }, m => { sample = m })({})
    assert.equal(sample.cached, cached > 1000 ? undefined : cached)
    assert.equal(new Set(sample.breakdown.map(r=>r.key)).size, 8)
    assert.equal(sample.breakdown.reduce((n,r)=>n+r.tokens,0),1000)
    assert.equal(JSON.stringify(sample).includes('private'), false)
  }
  assert.deepEqual(usageOf({usage:{prompt_tokens:56,prompt_tokens_details:{cached_tokens:0}}}),{input:56,cached:0})
  assert.deepEqual(usageOf({usageMetadata:{promptTokenCount:77,cachedContentTokenCount:30}}),{input:77,cached:30})
  assert.deepEqual(usageOf({usage:{input_tokens:10,cache_creation_input_tokens:20,cache_read_input_tokens:100}}),{input:130,cached:100})
})

test('response metadata survives split streaming events and history compaction without payloads', async () => {
  const { compactTurns } = await import('../history_store.mjs')
  let m
  await meterRequest(async o => {
    o.onUsage(usageOf({response:{model:'actual-v1',text:'private'}}))
    o.onUsage(usageOf({response:{usage:{input_tokens:120,output_tokens:30,output_tokens_details:{reasoning_tokens:7},cost_usd:0.01}}}))
  }, sample => { m = sample })({})
  const [turn] = compactTurns([{id:'a',prompt:'q',answer:'a',metrics:[m]}])
  assert.equal(turn.metrics[0].responseModel,'actual-v1')
  assert.equal(turn.metrics[0].costUsd,0.01)
  assert.equal(turn.metrics[0].thinking,7)
  assert.equal(turn.metrics[0].output,30)
  assert.ok(!JSON.stringify(turn.metrics).includes('private'))
  assert.equal(usageOf({model:'<bad>',cost_usd:-1}),undefined)
})
