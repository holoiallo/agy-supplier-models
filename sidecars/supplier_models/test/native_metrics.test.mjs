import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeMetrics } from '../native_metrics.mjs'

test('late registration, reload in both orders, navigation and native switch', () => {
  const host = new EventTarget()
  let cid = 'A', provider, disposed = 0, registrations = 0
  const invalidations = []
  const state = { selected: { ref:'test::alpha' }, liveTurns: new Map() }
  const install = () => createNativeMetrics({host,state,conversationId:()=>cid,modelByRef:()=>({contextWindow:512000}),
    history:()=>[{id:'1',ref:'test::alpha',metrics:[{input:1000,output:15,cached:0,tps:3}]}]})
  function boot() {
    host.__agyPowertools = {metrics:{apiVersion:1,registerProvider(p) {
      registrations++
      provider = p
      return {invalidate: id => invalidations.push(id),dispose:()=>disposed++}
    }}}
    host.dispatchEvent(new Event('agy-powertools:metrics-ready'))
  }
  const first = install()
  first.refresh()
  assert.equal(registrations,0)
  boot()
  host.dispatchEvent(new Event('agy-powertools:metrics-ready'))
  assert.equal(registrations,1)
  const read = conversationId => provider.getSnapshot({conversationId})
  assert.equal(read('A').contextWindow.cacheReadTokens,0)
  assert.equal(read('A').contextWindow.usedTokens,1000)
  assert.equal(read('A').telemetry.latestTps,3)
  cid='B'; first.refresh()
  assert.deepEqual(invalidations,['A','B'])
  assert.equal(read('A'),null)
  state.selected=null; first.refresh()
  assert.equal(read('B'),null)
  boot(); first.dispose(); boot()
  assert.equal(registrations,2)
  const next=install()
  assert.equal(registrations,3)
  next.dispose()
  assert.equal(disposed,3)
})

test('a lost sidecar releases its metrics and re-registers on return', () => {
  let expire, active = 0
  const host = {setTimeout(fn) { expire=fn; return 1 },clearTimeout(){},
    __agyPowertools:{metrics:{apiVersion:1,registerProvider() { active++; return {dispose(){ active-- }} }}}}
  const m = createNativeMetrics({host})
  assert.equal(active,1)
  expire(); assert.equal(active,0)
  m.heartbeat(); assert.equal(active,1)
  m.dispose(); assert.equal(active,0)
})

test('measured input survives provisional tool and turn updates, never carries stale cache into measured input', () => {
  let read
  const host = {__agyPowertools:{metrics:{apiVersion:1,registerProvider(p){read=()=>p.getSnapshot({conversationId:'A'});return {dispose(){}}}}}}
  const ref='test::alpha', state={selected:{ref},liveTurns:new Map()}
  const rows=[{id:'1',ref,metrics:[{input:1000,output:300,cached:800}]}]
  const m=createNativeMetrics({host,state,history:()=>rows,conversationId:()=>'A',modelByRef:()=>({contextWindow:512000})})
  rows.push({id:'2',ref,pending:true,metrics:[{input:9000,output:123,estimated:true}]})
  assert.equal(read().contextWindow.usedTokens,1000)
  assert.equal(read().contextWindow.cacheReadTokens,800)
  assert.equal(read().telemetry.cacheSampleInputTokens,1000)
  rows[1].metrics[0]={input:400,output:12,cached:0}
  assert.equal(read().contextWindow.usedTokens,400)
  assert.equal(read().contextWindow.cacheReadTokens,0)
  rows[1].metrics.push({input:450,output:23})
  assert.equal(read().contextWindow.cacheReadTokens,undefined)
  assert.equal(read().telemetry.cacheReadTokens,800)
  assert.equal(read().telemetry.cacheSampleInputTokens,1400)
  state.selected={ref:'test::beta'}
  assert.equal(read().contextWindow,undefined)
  assert.deepEqual(read().telemetry,{})
  state.selected={ref:'other::alpha'}
  assert.deepEqual(read().telemetry,{})
  rows.push({id:'3',ref:'other::alpha',metrics:[{input:20,output:10,cached:0,tps:195}],tools:[{elapsedMs:90}]})
  assert.equal(read().telemetry.latestTps,195)
  assert.equal(read().telemetry.totalTokens,30)
  assert.equal(read().telemetry.turnCount,1)
  assert.equal(read().telemetry.toolTimeMs,90)
  state.selected={ref}
  assert.equal(read().telemetry.requestCount,3)
  assert.equal(read().requests.length,3)
  assert.equal(read().telemetry.totalTokens,2185)
  assert.equal(read().telemetry.toolCount,0)
  assert.equal(read().contextWindow.usedTokens,450)
  m.dispose()
})
