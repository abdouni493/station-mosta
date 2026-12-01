/**
 * Regression guard for the 2026-12-02 startup outage.
 *
 * `app_bootstrap_phase2` returned 5 646 kB in one statement and took 7.06 s
 * against the 8 s `statement_timeout` of the `authenticated` role. When it went
 * over, Postgres cancelled it (57014). Two such failures opened the ONE shared
 * read circuit, and the next login was refused with «Backend cooling down;
 * retry in 30 seconds» — reported against `app_bootstrap_phase1`, a 31 kB
 * request measured at 274 ms that was never the slow query.
 *
 * So: a failing BULK startup read must not be able to cool down the
 * startup-CRITICAL circuit. If this test ever fails, a background read can lock
 * users out of the application again.
 */
import assert from 'node:assert/strict';
import { resilientFetch } from './supabase';

const original = globalThis.fetch;
try {
  const bulk = 'https://test.invalid/rest/v1/rpc/app_bootstrap_slice';
  const critical = 'https://test.invalid/rest/v1/rpc/app_bootstrap_phase1';
  const opts = (body: string) => ({ method: 'POST', headers: { Authorization: 'Bearer test-only' }, body });

  // The backend cancels the bulk phase-2 reads, as the statement timeout did.
  let bulkCalls = 0;
  globalThis.fetch = async () => { bulkCalls++; return new Response('canceling statement due to statement timeout', { status: 503 }); };
  await assert.rejects(resilientFetch(bulk, opts('{"tbls":["brigade_accounting"]}')), /503/);
  await assert.rejects(resilientFetch(bulk, opts('{"tbls":["treasury_transactions"]}')), /503/);
  assert.equal(bulkCalls, 2);                 // one network attempt each, no replay

  // Two failures: the BULK circuit is open and refuses further bulk reads.
  await assert.rejects(resilientFetch(bulk, opts('{"tbls":["expenses"]}')), /cooling down/);
  assert.equal(bulkCalls, 2);                 // refused without touching the network

  // The startup-critical read must still go through — this is the whole point.
  let criticalCalls = 0;
  globalThis.fetch = async () => {
    criticalCalls++;
    return new Response('{"tanks":[]}', { headers: { 'content-type': 'application/json' } });
  };
  const res = await resilientFetch(critical, opts('{}'));
  assert.equal(res.status, 200);
  assert.equal(criticalCalls, 1);             // login NOT cooled down by the bulk failure
  assert.deepEqual(await res.json(), { tanks: [] });

  console.log('PASS bulk read outage does not cool down the startup-critical circuit');
} finally { globalThis.fetch = original; }
