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
  assert.equal(read('A').contextWindow.usedTokens,1015)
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
