/**
 * Les lectures des PARTIES (Cafétéria, Lavage) et celles du démarrage carburant
 * ne partagent plus ni leurs places ni leur disjoncteur.
 *
 * Avant : la lecture de `biz_store` (6,2 Mo) passait par le même budget de
 * trois lectures que les tranches de démarrage. Deux délais dépassés d'un côté
 * ouvraient le disjoncteur de l'autre, toutes les relectures de secours de la
 * phase 2 échouaient d'un coup (« Backend cooling down ») et l'écran finissait
 * sur « Erreur de chargement : Erreur inconnue ». Si ce test échoue, une
 * lecture lente de la Cafétéria peut de nouveau faire tomber le démarrage.
 *
 *   npx tsx src/lib/bizReadIsolation.test.ts
 */
import assert from 'node:assert/strict';
import { resilientFetch, singlePartOf } from './supabase';

const original = globalThis.fetch;
const get = { method: 'GET', headers: { Authorization: 'Bearer test-only' } };
const post = (body: string) => ({ method: 'POST', headers: { Authorization: 'Bearer test-only' }, body });
const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });

try {
  // ── 1. La partie en panne n'arrête pas le démarrage ──────────────────────
  const blob = (n: number) => `https://test.invalid/rest/v1/biz_store?select=rev%2Ccafeteria%3Astate-%3Ecafeteria&id=eq.biz-v1&n=${n}`;
  let bizCalls = 0;
  globalThis.fetch = async () => { bizCalls++; return new Response('upstream timeout', { status: 504 }); };
  await assert.rejects(resilientFetch(blob(1), get), /504/);
  await assert.rejects(resilientFetch(blob(2), get), /504/);
  await assert.rejects(resilientFetch(blob(3), get), /cooling down/);
  assert.equal(bizCalls, 2);                  // circuit des parties ouvert, sans réseau

  let sliceCalls = 0;
  globalThis.fetch = async () => { sliceCalls++; return json({ expenses: [] }); };
  const slice = await resilientFetch('https://test.invalid/rest/v1/rpc/app_bootstrap_slice', post('{"tbls":["expenses"]}'));
  assert.equal(slice.status, 200);
  assert.equal(sliceCalls, 1);                // le démarrage n'est PAS refroidi par la partie
  assert.deepEqual(await slice.json(), { expenses: [] });

  // ── 2. Et inversement : le démarrage en panne n'arrête pas la Cafétéria ──
  // 31 s plus tard : le disjoncteur des parties, ouvert ci-dessus, a refroidi.
  const realNow = Date.now;
  const later = realNow() + 31_000;
  Date.now = () => later;
  globalThis.fetch = async () => new Response('canceling statement due to statement timeout', { status: 503 });
  await assert.rejects(resilientFetch('https://test.invalid/rest/v1/rpc/app_bootstrap_slice', post('{"tbls":["a"]}')), /503/);
  await assert.rejects(resilientFetch('https://test.invalid/rest/v1/rpc/app_bootstrap_slice', post('{"tbls":["b"]}')), /503/);
  await assert.rejects(resilientFetch('https://test.invalid/rest/v1/rpc/app_bootstrap_slice', post('{"tbls":["c"]}')), /cooling down/);

  let productCalls = 0;
  globalThis.fetch = async () => { productCalls++; return json([{ id: 'p1' }]); };
  const products = await resilientFetch('https://test.invalid/rest/v1/biz_products?select=*', get);
  assert.equal(products.status, 200);
  assert.equal(productCalls, 1);
  assert.deepEqual(await products.json(), [{ id: 'p1' }]);

  // ── 3. Le Lavage en échec ne retient pas la Cafétéria ─────────────────────
  // Sa lecture de fond (5,4 Mo) dépasse son délai deux fois : son disjoncteur
  // s'ouvre — le sien seulement. La Cafétéria se relit, et le coup d'œil à la
  // révision qui précède chaque vente passe toujours.
  const later2 = realNow() + 62_000;
  Date.now = () => later2;
  const lav = (n: number) => `https://test.invalid/rest/v1/biz_store?select=rev%2Clavage%3Astate-%3Elavage&id=eq.biz-v1&n=${n}`;
  let lavCalls = 0;
  globalThis.fetch = async () => { lavCalls++; return new Response('upstream timeout', { status: 504 }); };
  await assert.rejects(resilientFetch(lav(1), get), /504/);
  await assert.rejects(resilientFetch(lav(2), get), /504/);
  await assert.rejects(resilientFetch(lav(3), get), /cooling down/);
  assert.equal(lavCalls, 2, 'disjoncteur du Lavage ouvert, sans réseau');

  let cafCalls = 0;
  globalThis.fetch = async (input: RequestInfo | URL) => {
    cafCalls++;
    return String(input).includes('cafeteria') ? json([{ rev: 7, cafeteria: { sales: [] } }]) : json([{ rev: 7 }]);
  };
  const caf = await resilientFetch(blob(10), get);
  assert.equal(caf.status, 200);
  const peek = await resilientFetch('https://test.invalid/rest/v1/biz_store?select=rev&id=eq.biz-v1', get);
  assert.equal(peek.status, 200);
  assert.deepEqual(await peek.json(), [{ rev: 7 }]);
  assert.equal(cafCalls, 2, 'la Cafétéria et la révision passent');

  Date.now = realNow;

  // ── 4. Quelle requête va à quel disjoncteur ───────────────────────────────
  const u = (select: string) => `https://test.invalid/rest/v1/biz_store?select=${encodeURIComponent(select)}&id=eq.biz-v1`;
  assert.equal(singlePartOf(u('rev,cafeteria:state->cafeteria')), 'cafeteria');
  assert.equal(singlePartOf(u('rev,lavage:state->lavage')), 'lavage');
  assert.equal(singlePartOf(u('rev,cafeteria:state->cafeteria,lavage:state->lavage')), null);
  assert.equal(singlePartOf(u('rev')), null);
  assert.equal(singlePartOf(u('rev,state')), null);
  assert.equal(singlePartOf('https://test.invalid/rest/v1/biz_store?select=rev,cafeteria:state-%3Ecafeteria'), 'cafeteria');

  console.log('PASS parts reads and startup reads keep separate budgets and circuits');
} finally { globalThis.fetch = original; }
