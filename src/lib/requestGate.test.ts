import assert from 'node:assert/strict';
import { RequestGate, SessionEpoch, missingRpc } from './requestGate';
import { summarizeHydration } from './hydrationSummary';
const deferred = () => { let resolve!: (v: number) => void; const promise = new Promise<number>(r => resolve = r); return {promise, resolve}; };
const gate = new RequestGate(3);
const d = deferred(); let calls = 0;
const a = gate.run('userA:role', () => { calls++; return d.promise; });
const b = gate.run('userA:role', () => { calls++; return d.promise; });
d.resolve(7); assert.deepEqual(await Promise.all([a,b]), [7,7]); assert.equal(calls,1);
let active=0, peak=0;
await Promise.all(Array.from({length:48},(_,i)=>gate.run('table:'+i,async()=>{
 active++; peak=Math.max(peak,active); await new Promise(r=>setTimeout(r,1)); active--; return i;
})));
assert.equal(peak,3);
let now=0, attempts=0; const outage=new RequestGate(1,()=>now);
const bad=()=>{ attempts++; return Promise.reject(new Error('timeout')); };
await Promise.allSettled(Array.from({length:48},(_,i)=>outage.run(String(i),bad)));
assert.equal(attempts,2); // queued fallbacks rejected without network replay
now=30_001; const probe=deferred();
const recovery=outage.run('probe',()=>probe.promise);
const queued=outage.run('after',async()=>9); probe.resolve(8);
assert.deepEqual(await Promise.all([recovery,queued]),[8,9]);
assert.equal(missingRpc({code:'57014'}),false); assert.equal(missingRpc({code:'PGRST202'}),true);
const epoch=new SessionEpoch(); const old=epoch.next(); epoch.next();
assert.equal(epoch.current(old),false); // switch, logout or cleanup invalidates old completion
const latest=epoch.next(); assert.equal(epoch.current(latest),true);
assert.equal(summarizeHydration({}).status,'pending');
assert.equal(summarizeHydration({a:{state:'ready'},b:{state:'error'}}).status,'partial');
assert.equal(summarizeHydration({a:{state:'error'}}).status,'failed');
assert.equal(summarizeHydration({a:{state:'ready'}}).status,'ready');
assert.equal(summarizeHydration({a:{state:'loading'}}).status,'pending');
console.log('PASS deduplication, 48-read concurrency bound, outage circuit, recovery, RPC classification, session epochs, hydration states');
// A stale role completion cannot mutate the role of a replacement session.
const race=new SessionEpoch(); let role='pompiste'; const oldRole=deferred();
const oldEpoch=race.next();
const pendingRole=oldRole.promise.then(()=>{if(race.current(oldEpoch))role='admin';});
race.next(); oldRole.resolve(1); await pendingRole; assert.equal(role,'pompiste');
// Half-open recovery allows exactly one probe with spare concurrency slots.
let clock=0; const half=new RequestGate(3,()=>clock);
await half.run('fail1',bad).catch(()=>{}); await half.run('fail2',bad).catch(()=>{});
clock=30_001; const h=deferred(); const hp=half.run('half',()=>h.promise);
await assert.rejects(half.run('other',async()=>1),/cooling down/);
h.resolve(1); await hp; assert.equal(await half.run('recovered',async()=>2),2);
console.log('PASS delayed role completion and exclusive half-open probe');
