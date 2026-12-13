/**
 * ─── Synchronisation par partie : rapide, et sans jamais perdre une ligne ──────
 *
 * Un faux serveur reproduit EXACTEMENT la règle des fonctions SQL :
 *   • `biz_store_save_delta` — refus sur révision périmée (avec l'état complet),
 *     lignes remplacées par `id`, suppressions dans toute la partie, pierres
 *     tombales fusionnées, comptes rendus ;
 *   • `biz_store_save` — refus sur révision périmée, accepté SANS condition
 *     quand la révision envoyée est nulle (d'où l'interdiction de le faire
 *     sans lecture réussie).
 *
 *   npx tsx src/lib/bizSyncEngine.test.ts
 * ──────────────────────────────────────────────────────────────────────────────
 */
import assert from 'node:assert/strict';
import { BizSyncEngine, BizServer, BizModulesRead, BizWriteResult, BizPeek } from './bizSyncEngine';
import { BizState, ModuleKey, ModuleState } from './bizConfig';
import { emptyBizState, EMPTY_MODULE } from './bizSeed';
import { BizDelta } from './bizDelta';

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));
const MODS: ModuleKey[] = ['cafeteria', 'lavage'];

class FakeServer implements BizServer {
  state: any;
  rev: number;
  reads: ModuleKey[][] = [];
  deltas: { delta: BizDelta; baseRev: number }[] = [];
  fulls: { state: BizState; baseRev: number | null }[] = [];
  peeks = 0;
  failReads = 0;
  failPeeks = 0;
  deltaMissing = false;
  /** Appelé juste avant d'appliquer une écriture : simule un autre poste. */
  beforeWrite: (() => void) | null = null;
  /** Lectures retenues (réseau lent) : chaque lecture d'une de ces parties attend `release()`. */
  slow = new Set<ModuleKey>();
  private held: (() => void)[] = [];
  release() { const h = this.held; this.held = []; h.forEach(fn => fn()); }

  constructor(state: any, rev = 100) { this.state = clone(state); this.rev = rev; }

  async peekRev(): Promise<BizPeek> {
    this.peeks++;
    if (this.failPeeks > 0) { this.failPeeks--; return { status: 'error', error: 'TimeoutError' }; }
    if (!this.state) return { status: 'absent' };
    return { status: 'ok', rev: this.rev };
  }

  async readModules(modules: ModuleKey[]): Promise<BizModulesRead> {
    this.reads.push([...modules]);
    if (this.failReads > 0) { this.failReads--; return { status: 'error', error: 'Backend cooling down' }; }
    if (!this.state) return { status: 'absent' };
    // Instantané pris à l'arrivée de la requête, livré quand le réseau le permet.
    const snapshot = clone(this.state);
    const rev = this.rev;
    if (modules.some(m => this.slow.has(m))) await new Promise<void>(r => this.held.push(r));
    const out: any = {};
    for (const m of modules) out[m] = clone(snapshot[m] ?? null);
    return { status: 'ok', rev, modules: out };
  }


  async saveDelta(delta: BizDelta, baseRev: number): Promise<BizWriteResult> {
    if (this.deltaMissing) return { ok: false, needFull: true };
    const hook = this.beforeWrite; this.beforeWrite = null; hook?.();
    this.deltas.push({ delta: clone(delta), baseRev });
    if (!this.state) return { ok: false, needFull: true };
    if (baseRev !== this.rev) return { ok: false, conflict: true, rev: this.rev, remote: { state: clone(this.state), rev: this.rev } };
    applyDelta(this.state, clone(delta));
    this.rev++;
    return { ok: true, rev: this.rev, counts: countsOf(this.state) };
  }

  async saveFull(state: BizState, baseRev: number | null): Promise<BizWriteResult> {
    const hook = this.beforeWrite; this.beforeWrite = null; hook?.();
    this.fulls.push({ state: clone(state), baseRev });
    if (this.state && baseRev !== null && baseRev !== this.rev) {
      return { ok: false, conflict: true, remote: { state: clone(this.state), rev: this.rev } };
    }
    this.state = clone(state);
    this.rev++;
    return { ok: true, rev: this.rev };
  }

  /** Un AUTRE poste ajoute une ligne (par delta, comme le vrai client). */
  otherTerminalAdds(module: ModuleKey, coll: string, row: any) {
    applyDelta(this.state, { upserts: { [module]: { [coll]: [row] } }, deletes: {}, scalars: {} });
    this.rev++;
  }
}

/** Même règle que `biz_store_save_delta` (supabase/optimizations/biz_store_delta.sql). */
function applyDelta(state: any, delta: BizDelta) {
  for (const [mod, colls] of Object.entries(delta.upserts || {})) {
    for (const [coll, rows] of Object.entries(colls)) {
      const ids = new Set((rows as any[]).map(r => r?.id).filter(Boolean));
      const existing = Array.isArray(state[mod]?.[coll]) ? state[mod][coll] : [];
      state[mod][coll] = [...(rows as any[]), ...existing.filter((x: any) => !ids.has(x?.id))];
    }
  }
  for (const [mod, d] of Object.entries(delta.deletes || {})) {
    const ids = new Set(d.ids || []);
    if (ids.size) {
      for (const [coll, v] of Object.entries(state[mod] || {})) {
        if (Array.isArray(v)) state[mod][coll] = v.filter((x: any) => !ids.has(x?.id));
      }
    }
    state[mod].deletedIds = { ...(state[mod].deletedIds || {}), ...(d.tombstones || {}) };
  }
  for (const [mod, sc] of Object.entries(delta.scalars || {})) {
    for (const [k, v] of Object.entries(sc)) state[mod][k] = v;
  }
}

function countsOf(state: any) {
  const out: any = {};
  for (const [mod, m] of Object.entries(state)) {
    const per: any = {};
    for (const [k, v] of Object.entries(m as any)) if (Array.isArray(v)) per[k] = v.length;
    out[mod] = per;
  }
  return out;
}

function makeHost(initial: BizState = emptyBizState()) {
  const host = {
    local: initial,
    sets: 0,
    getLocal: () => host.local,
    setLocal: (next: BizState) => { host.sets++; host.local = next; },
    migrateModule: (_m: ModuleKey, raw: unknown): ModuleState =>
      ({ ...EMPTY_MODULE(), deletedIds: {}, ...((raw && typeof raw === 'object') ? raw as object : {}) }) as ModuleState,
  };
  return host;
}

const sale = (id: string, at = '2026-12-13T10:00:00.000Z', total = 100) => ({ id, total, date: at, _upd: at });

function seedServer() {
  const s = emptyBizState() as any;
  s.cafeteria.sales = [sale('c1'), sale('c2')];
  s.cafeteria.deletedIds = {};
  s.lavage.sales = Array.from({ length: 50 }, (_, i) => sale(`l${i}`));
  s.lavage.reparations = [{ id: 'r1', status: 'done', _upd: '2026-12-01T00:00:00.000Z' }];
  s.lavage.deletedIds = {};
  return s;
}

/** Ajout local, comme le réducteur : nouvel objet de partie, ligne horodatée. */
function addLocal(host: ReturnType<typeof makeHost>, m: ModuleKey, coll: keyof ModuleState, row: any) {
  const mod = host.local[m] as any;
  host.local = { ...host.local, [m]: { ...mod, [coll]: [row, ...(mod[coll] || [])] } } as BizState;
}

let passed = 0;
async function test(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

await test('la Cafétéria se charge SEULE : le Lavage n\'est jamais lu', async () => {
  const server = new FakeServer(seedServer());
  const host = makeHost();
  const engine = new BizSyncEngine(server, host, host.local);
  engine.setManaged(['cafeteria']);
  const res = await engine.refresh(['cafeteria', 'lavage']);
  assert.equal(res.ok, true);
  assert.deepEqual(server.reads, [['cafeteria']]);
  assert.deepEqual(host.local.cafeteria.sales.map((s: any) => s.id).sort(), ['c1', 'c2']);
  assert.equal(host.local.lavage.sales.length, 0);
  assert.equal(engine.hasPending(), false, 'rien à renvoyer après un simple chargement');
});

await test('une vente part en DELTA, limitée à sa partie — l\'autre n\'est pas touchée', async () => {
  const server = new FakeServer(seedServer());
  const host = makeHost();
  const engine = new BizSyncEngine(server, host, host.local);
  engine.setManaged(['cafeteria']);
  await engine.refresh(['cafeteria']);
  const lavageBefore = clone(server.state.lavage);
  addLocal(host, 'cafeteria', 'sales', sale('c3', '2026-12-13T11:00:00.000Z'));
  assert.equal(engine.hasPending(), true);
  const out = await engine.save();
  assert.equal(out.ok, true);
  assert.equal(server.fulls.length, 0, 'aucun envoi complet');
  assert.equal(server.deltas.length, 1);
  assert.deepEqual(Object.keys(server.deltas[0].delta.upserts), ['cafeteria']);
  assert.deepEqual(server.deltas[0].delta.upserts.cafeteria.sales.map((r: any) => r.id), ['c3']);
  assert.ok(server.state.cafeteria.sales.some((s: any) => s.id === 'c3'));
  assert.deepEqual(server.state.lavage, lavageBefore);
  assert.equal(engine.hasPending(), false);
});

await test('le Lavage écrit entre-temps : seule la Cafétéria est relue, rien n\'est perdu', async () => {
  const server = new FakeServer(seedServer());
  const host = makeHost();
  const engine = new BizSyncEngine(server, host, host.local);
  engine.setManaged(['cafeteria']);
  await engine.refresh(['cafeteria']);
  server.otherTerminalAdds('lavage', 'sales', sale('l-new', '2026-12-13T12:00:00.000Z'));
  server.otherTerminalAdds('cafeteria', 'sales', sale('c-other', '2026-12-13T12:01:00.000Z'));
  addLocal(host, 'cafeteria', 'sales', sale('c-mine', '2026-12-13T12:02:00.000Z'));
  server.reads = [];
  const out = await engine.save();
  assert.equal(out.ok, true);
  assert.deepEqual(server.reads, [['cafeteria']], 'relit la Cafétéria à la révision courante, jamais le Lavage');
  const ids = server.state.cafeteria.sales.map((s: any) => s.id);
  assert.ok(ids.includes('c-other') && ids.includes('c-mine') && ids.includes('c1'));
  assert.ok(server.state.lavage.sales.some((s: any) => s.id === 'l-new'), 'la vente du Lavage est intacte');
  assert.ok(host.local.cafeteria.sales.some((s: any) => s.id === 'c-other'), 'la vente de l\'autre poste apparaît ici');
  assert.equal(server.fulls.length, 0);
});

await test('course entre la lecture et l\'envoi : refus, fusion de la réponse, nouvel envoi', async () => {
  const server = new FakeServer(seedServer());
  const host = makeHost();
  const engine = new BizSyncEngine(server, host, host.local);
  engine.setManaged(['cafeteria']);
  await engine.refresh(['cafeteria']);
  addLocal(host, 'cafeteria', 'sales', sale('mine', '2026-12-13T13:00:00.000Z'));
  server.beforeWrite = () => server.otherTerminalAdds('cafeteria', 'sales', sale('theirs', '2026-12-13T13:00:01.000Z'));
  const out = await engine.save();
  assert.equal(out.ok, true);
  const ids = server.state.cafeteria.sales.map((s: any) => s.id);
  assert.ok(ids.includes('mine') && ids.includes('theirs'), 'les deux ventes survivent');
  assert.ok(host.local.cafeteria.sales.some((s: any) => s.id === 'theirs'));
  assert.equal(server.fulls.length, 0);
});

await test('lecture impossible : RIEN n\'est écrit (plus d\'écrasement aveugle)', async () => {
  const server = new FakeServer(seedServer());
  const before = clone(server.state);
  const host = makeHost();
  const engine = new BizSyncEngine(server, host, host.local);
  server.failReads = 10;
  const loaded = await engine.refresh(['cafeteria', 'lavage']);
  assert.equal(loaded.ok, false);
  addLocal(host, 'cafeteria', 'sales', sale('offline', '2026-12-13T14:00:00.000Z'));
  const out = await engine.save();
  assert.equal(out.ok, false, 'l\'erreur remonte');
  assert.equal(server.deltas.length + server.fulls.length, 0, 'aucune écriture');
  assert.deepEqual(server.state, before, 'le serveur est intact');
  assert.equal(engine.hasPending(), true, 'la vente reste à envoyer');
  // Le réseau revient : la vente part, et les 50 ventes du Lavage sont là.
  server.failReads = 0;
  const retry = await engine.save();
  assert.equal(retry.ok, true);
  assert.ok(server.state.cafeteria.sales.some((s: any) => s.id === 'offline'));
  assert.equal(server.state.lavage.sales.length, 50);
});

await test('coup d\'œil impossible : rien n\'est écrit non plus', async () => {
  const server = new FakeServer(seedServer());
  const host = makeHost();
  const engine = new BizSyncEngine(server, host, host.local);
  await engine.refresh(['cafeteria']);
  addLocal(host, 'cafeteria', 'sales', sale('x', '2026-12-13T14:30:00.000Z'));
  server.failPeeks = 1;
  const out = await engine.save();
  assert.equal(out.ok, false);
  assert.equal(server.deltas.length + server.fulls.length, 0);
});

await test('envoi complet d\'un employé de Cafétéria : le Lavage repart tel que le serveur l\'a', async () => {
  const server = new FakeServer(seedServer());
  server.deltaMissing = true;                               // fonction différentielle absente
  const stale = emptyBizState() as any;
  stale.lavage.sales = [sale('ghost', '2025-01-01T00:00:00.000Z')];   // vieille copie locale
  const host = makeHost(stale);
  const engine = new BizSyncEngine(server, host, host.local);
  engine.setManaged(['cafeteria']);
  await engine.refresh(['cafeteria']);
  addLocal(host, 'cafeteria', 'sales', sale('c9', '2026-12-13T15:00:00.000Z'));
  const out = await engine.save();
  assert.equal(out.ok, true);
  assert.equal(server.fulls.length, 1);
  assert.equal(server.fulls[0].baseRev, 100, 'avec la révision lue — jamais sans');
  assert.equal(server.state.lavage.sales.length, 50);
  assert.ok(!server.state.lavage.sales.some((s: any) => s.id === 'ghost'), 'la copie locale du Lavage n\'est pas écrite');
  assert.ok(server.state.cafeteria.sales.some((s: any) => s.id === 'c9'));
});

await test('suppression : l\'id disparaît du serveur et sa pierre tombale est posée', async () => {
  const server = new FakeServer(seedServer());
  const host = makeHost();
  const engine = new BizSyncEngine(server, host, host.local);
  await engine.refresh(['cafeteria']);
  const mod = host.local.cafeteria as any;
  host.local = {
    ...host.local,
    cafeteria: { ...mod, sales: mod.sales.filter((s: any) => s.id !== 'c1'), deletedIds: { ...mod.deletedIds, c1: '2026-12-13T16:00:00.000Z' } },
  };
  const out = await engine.save();
  assert.equal(out.ok, true);
  assert.ok(!server.state.cafeteria.sales.some((s: any) => s.id === 'c1'));
  assert.equal(server.state.cafeteria.deletedIds.c1, '2026-12-13T16:00:00.000Z');
});

await test('comptes inattendus (doublon côté serveur) : réparé, jamais en boucle', async () => {
  const seeded = seedServer();
  seeded.cafeteria.sales = [sale('c1'), sale('c1'), sale('c2')];   // doublon hérité
  const server = new FakeServer(seeded);
  const host = makeHost();
  const engine = new BizSyncEngine(server, host, host.local);
  await engine.refresh(['cafeteria', 'lavage']);
  addLocal(host, 'cafeteria', 'sales', sale('c3', '2026-12-13T17:00:00.000Z'));
  const out = await engine.save();
  assert.equal(out.ok, true);
  const ids = server.state.cafeteria.sales.map((s: any) => s.id).sort();
  assert.deepEqual(ids, ['c1', 'c2', 'c3'], 'doublon résorbé, vente présente');
  assert.equal(server.state.lavage.sales.length, 50);
});

await test('installation neuve : le premier enregistrement crée la ligne', async () => {
  const server = new FakeServer(null);
  server.state = null;
  const host = makeHost();
  const engine = new BizSyncEngine(server, host, host.local);
  await engine.refresh(['cafeteria', 'lavage']);
  addLocal(host, 'cafeteria', 'sales', sale('first', '2026-12-13T18:00:00.000Z'));
  const out = await engine.save();
  assert.equal(out.ok, true);
  assert.equal(server.fulls.length, 1);
  assert.equal(server.fulls[0].baseRev, null);
  assert.ok(server.state.cafeteria.sales.some((s: any) => s.id === 'first'));
});

await test('révision annoncée : seule la partie périmée est signalée, relecture sans re-rendu inutile', async () => {
  const server = new FakeServer(seedServer());
  const host = makeHost();
  const engine = new BizSyncEngine(server, host, host.local);
  await engine.refresh(['cafeteria', 'lavage']);
  assert.deepEqual(engine.staleModules(MODS), []);
  server.otherTerminalAdds('lavage', 'sales', sale('l-x', '2026-12-13T19:00:00.000Z'));
  engine.noteRev(server.rev);
  assert.deepEqual(engine.staleModules(MODS), ['cafeteria', 'lavage'], 'la révision est globale : les deux sont à vérifier');
  const sets = host.sets;
  const before = host.local.cafeteria;
  await engine.refresh(['cafeteria']);
  assert.equal(host.local.cafeteria, before, 'rien de neuf dans la Cafétéria : même objet');
  assert.equal(host.sets, sets, 'aucun nouveau rendu');
  assert.deepEqual(engine.staleModules(MODS), ['lavage']);
  // Notre propre écriture fait avancer les parties qu'on savait exactes.
  await engine.refresh(['lavage']);
  addLocal(host, 'cafeteria', 'sales', sale('c-own', '2026-12-13T19:05:00.000Z'));
  await engine.save();
  engine.noteRev(server.rev);                                // écho de notre propre écriture
  assert.deepEqual(engine.staleModules(MODS), [], 'l\'écho de notre écriture ne fait rien relire');
});

await test('une ligne saisie ici puis relue du serveur n\'est PAS renvoyée (ordre des clés)', async () => {
  const server = new FakeServer(seedServer());
  const host = makeHost();
  const engine = new BizSyncEngine(server, host, host.local);
  await engine.refresh(['cafeteria']);
  addLocal(host, 'cafeteria', 'sales', { total: 5, id: 'k1', date: '2026-12-13T20:00:00.000Z', _upd: '2026-12-13T20:00:00.000Z' });
  await engine.save();
  // Le serveur (jsonb) rend les clés dans un autre ordre.
  const row = server.state.cafeteria.sales.find((s: any) => s.id === 'k1');
  const reordered = { _upd: row._upd, id: row.id, date: row.date, total: row.total };
  server.state.cafeteria.sales = server.state.cafeteria.sales.map((s: any) => (s.id === 'k1' ? reordered : s));
  server.otherTerminalAdds('lavage', 'sales', sale('l-y', '2026-12-13T20:01:00.000Z'));
  engine.noteRev(server.rev);
  await engine.refresh(['cafeteria']);
  addLocal(host, 'cafeteria', 'sales', sale('k2', '2026-12-13T20:02:00.000Z'));
  server.deltas = [];
  await engine.save();
  assert.deepEqual(server.deltas[0].delta.upserts.cafeteria.sales.map((r: any) => r.id), ['k2']);
});

await test('un employé ne gère que sa partie : ses changements ailleurs ne partent jamais', async () => {
  const server = new FakeServer(seedServer());
  const host = makeHost();
  const engine = new BizSyncEngine(server, host, host.local);
  engine.setManaged(['cafeteria']);
  await engine.refresh(['cafeteria']);
  addLocal(host, 'lavage', 'sales', sale('not-mine', '2026-12-13T21:00:00.000Z'));
  assert.equal(engine.hasPending(), false);
  const out = await engine.save();
  assert.equal(out.ok, true);
  assert.equal(server.deltas.length + server.fulls.length, 0);
});

await test('un enregistrement attend le chargement en cours au lieu de relire la partie', async () => {
  const server = new FakeServer(seedServer());
  const host = makeHost();
  const engine = new BizSyncEngine(server, host, host.local);
  server.slow.add('lavage');
  const loading = engine.refresh(['lavage']);                 // premier chargement (lent)
  addLocal(host, 'lavage', 'sales', sale('l-fast', '2026-12-13T22:00:00.000Z'));
  const saving = engine.save();
  await new Promise(r => setTimeout(r, 5));
  server.release();
  assert.equal((await loading).ok, true);
  assert.equal((await saving).ok, true);
  assert.deepEqual(server.reads, [['lavage']], 'le Lavage n\'est lu qu\'une fois');
  assert.ok(server.state.lavage.sales.some((s: any) => s.id === 'l-fast'));
  assert.equal(server.state.lavage.sales.length, 51);
});

await test('une longue lecture de fond ne retient PAS l\'envoi d\'une vente', async () => {
  const server = new FakeServer(seedServer());
  const host = makeHost();
  const engine = new BizSyncEngine(server, host, host.local);
  await engine.refresh(['cafeteria']);
  server.slow.add('lavage');
  let lavageDone = false;
  const background = engine.refresh(['lavage']).then(r => { lavageDone = true; return r; });
  addLocal(host, 'cafeteria', 'sales', sale('c-now', '2026-12-13T22:10:00.000Z'));
  const out = await engine.save();
  assert.equal(out.ok, true);
  assert.equal(lavageDone, false, 'la vente est partie pendant que le Lavage se chargeait');
  assert.ok(server.state.cafeteria.sales.some((s: any) => s.id === 'c-now'));
  server.release();
  assert.equal((await background).ok, true);
  assert.equal(host.local.lavage.sales.length, 50);
  assert.equal(engine.hasPending(), false);
  // La lecture du Lavage date d'avant NOTRE écriture, qui ne touchait que la
  // Cafétéria : elle est donc toujours exacte — pas de second téléchargement.
  engine.noteRev(server.rev);
  assert.deepEqual(engine.staleModules(MODS), []);
  // Une écriture d'un AUTRE poste, elle, rend la partie à relire.
  server.otherTerminalAdds('lavage', 'sales', sale('l-other', '2026-12-13T22:11:00.000Z'));
  engine.noteRev(server.rev);
  assert.deepEqual(engine.staleModules(MODS), ['cafeteria', 'lavage']);
});

await test('journal hors ligne : la vente non envoyée survit à la fermeture et repart', async () => {
  const server = new FakeServer(seedServer());
  const host = makeHost();
  const engine = new BizSyncEngine(server, host, host.local);
  await engine.refresh(['cafeteria']);
  addLocal(host, 'cafeteria', 'sales', sale('offline-1', '2026-12-13T23:00:00.000Z'));
  const mod = host.local.cafeteria as any;
  host.local = { ...host.local, cafeteria: { ...mod, sales: mod.sales.filter((s: any) => s.id !== 'c2'), deletedIds: { c2: '2026-12-13T23:00:01.000Z' } } };
  server.failPeeks = 1;
  assert.equal((await engine.save()).ok, false, 'hors ligne');
  const partial = engine.pendingPartial('cafeteria') as any;
  assert.ok(partial, 'quelque chose à garder');
  assert.deepEqual(partial.sales.map((r: any) => r.id), ['offline-1'], 'seulement la ligne nouvelle — pas la partie entière');
  assert.deepEqual(partial.deletedIds, { c2: '2026-12-13T23:00:01.000Z' });
  const stored = JSON.parse(JSON.stringify(partial));

  // Nouvelle ouverture : l'état local part du journal, la base reste inconnue.
  const { mergeModuleState } = await import('./bizSync');
  const reopened = emptyBizState() as any;
  reopened.cafeteria = mergeModuleState(EMPTY_MODULE() as any, stored);
  const host2 = makeHost(reopened);
  const confirmedStart = { ...reopened, cafeteria: EMPTY_MODULE() };
  const engine2 = new BizSyncEngine(server, host2, confirmedStart);
  assert.equal(engine2.hasPending(), true);
  await engine2.refresh(['cafeteria']);
  assert.ok(host2.local.cafeteria.sales.some((s: any) => s.id === 'c1'), 'le reste de la partie est relu du serveur');
  assert.ok(!host2.local.cafeteria.sales.some((s: any) => s.id === 'c2'), 'la suppression tient');
  assert.equal((await engine2.save()).ok, true);
  const ids = server.state.cafeteria.sales.map((s: any) => s.id).sort();
  assert.deepEqual(ids, ['c1', 'offline-1']);
  assert.equal(server.fulls.length, 0, 'en delta');
  assert.equal(engine2.pendingPartial('cafeteria'), null);
});

await test('journal rouvert : un réglage ancien du serveur (sans horodatage) n\'est pas remis à zéro', async () => {
  const seeded = seedServer() as any;
  seeded.cafeteria.avgCostEnabled = true;          // réglé par une ancienne version : pas d'horodatage
  seeded.cafeteria.posPinned = ['p-cafe', 'p-the'];
  const server = new FakeServer(seeded);
  const host = makeHost();
  const engine = new BizSyncEngine(server, host, host.local);
  await engine.refresh(['cafeteria']);
  addLocal(host, 'cafeteria', 'sales', sale('offline-2', '2026-12-13T23:10:00.000Z'));
  server.failPeeks = 1;
  assert.equal((await engine.save()).ok, false, 'hors ligne');
  const stored = JSON.parse(JSON.stringify(engine.pendingPartial('cafeteria')));
  assert.deepEqual(Object.keys(stored), ['sales'], 'le journal ne garde que la vente');

  const { mergeModuleState } = await import('./bizSync');
  const reopened = emptyBizState() as any;
  reopened.cafeteria = mergeModuleState(EMPTY_MODULE() as any, stored);
  const host2 = makeHost(reopened);
  const engine2 = new BizSyncEngine(server, host2, { ...reopened, cafeteria: EMPTY_MODULE() });
  await engine2.refresh(['cafeteria']);
  assert.equal((await engine2.save()).ok, true);
  assert.equal(server.state.cafeteria.avgCostEnabled, true, 'coût moyen toujours activé');
  assert.deepEqual(server.state.cafeteria.posPinned, ['p-cafe', 'p-the'], 'accès rapides intacts');
  assert.ok(server.state.cafeteria.sales.some((s: any) => s.id === 'offline-2'));
  const sent = server.deltas.at(-1)!.delta;
  assert.equal(sent.scalars.cafeteria?.avgCostEnabled, undefined, 'aucun réglage renvoyé pour rien');
});

await test('premier chargement : les réglages anciens du serveur (sans horodatage) font foi', async () => {
  const seeded = seedServer() as any;
  seeded.cafeteria.avgCostEnabled = true;
  seeded.cafeteria.posPinned = ['p-cafe'];
  seeded.cafeteria.rappelConfig = { vidange: 90 };
  const server = new FakeServer(seeded);
  const host = makeHost();
  const engine = new BizSyncEngine(server, host, host.local);
  await engine.refresh(['cafeteria']);
  const mod = host.local.cafeteria as any;
  assert.equal(mod.avgCostEnabled, true, 'l\'écran montre le réglage du serveur');
  assert.deepEqual(mod.posPinned, ['p-cafe']);
  assert.deepEqual(mod.rappelConfig, { vidange: 90 });
  assert.equal(engine.hasPending(), false, 'rien à renvoyer');
  addLocal(host, 'cafeteria', 'sales', sale('first-1', '2026-12-13T23:20:00.000Z'));
  assert.equal((await engine.save()).ok, true);
  assert.deepEqual(server.deltas.at(-1)!.delta.scalars, {}, 'aucun réglage dans l\'envoi');
  assert.equal(server.state.cafeteria.avgCostEnabled, true);
  assert.deepEqual(server.state.cafeteria.posPinned, ['p-cafe']);

  // Un réglage changé ICI (horodaté) l'emporte toujours, puis tient à la relecture.
  host.local = { ...host.local, cafeteria: { ...host.local.cafeteria, avgCostEnabled: false, avgCostEnabledUpd: '2026-12-13T23:21:00.000Z' } as any };
  assert.equal((await engine.save()).ok, true);
  assert.equal(server.state.cafeteria.avgCostEnabled, false);
  server.otherTerminalAdds('cafeteria', 'sales', sale('other-9', '2026-12-13T23:22:00.000Z'));
  engine.noteRev(server.rev);
  await engine.refresh(['cafeteria']);
  assert.equal((host.local.cafeteria as any).avgCostEnabled, false, 'pas de retour en arrière');
});

await test('rien en attente : pas de journal', async () => {
  const server = new FakeServer(seedServer());
  const host = makeHost();
  const engine = new BizSyncEngine(server, host, host.local);
  await engine.refresh(['cafeteria']);
  assert.equal(engine.pendingPartial('cafeteria'), null);
  assert.equal(engine.pendingPartial('lavage'), null, 'partie jamais lue : base inconnue');
});

await test('envoi complet refusé : la réponse du serveur est refusionnée sans relecture', async () => {
  const server = new FakeServer(seedServer());
  server.deltaMissing = true;
  const host = makeHost();
  const engine = new BizSyncEngine(server, host, host.local);
  await engine.refresh(['cafeteria', 'lavage']);
  addLocal(host, 'cafeteria', 'sales', sale('full-1', '2026-12-13T23:30:00.000Z'));
  let raced = false;
  server.beforeWrite = () => {
    raced = true;
    server.otherTerminalAdds('lavage', 'sales', sale('l-race', '2026-12-13T23:30:01.000Z'));
  };
  server.reads = [];
  const out = await engine.save();
  assert.equal(out.ok, true);
  assert.ok(raced);
  assert.equal(server.reads.length, 1, 'une seule lecture complète : le refus portait déjà l\'état');
  assert.ok(server.state.lavage.sales.some((s: any) => s.id === 'l-race'), 'l\'écriture concurrente survit');
  assert.ok(server.state.cafeteria.sales.some((s: any) => s.id === 'full-1'));
});

await test('ligne absente au chargement, créée ensuite ailleurs : la partie est relue', async () => {
  const server = new FakeServer(null);
  server.state = null;
  const host = makeHost();
  const engine = new BizSyncEngine(server, host, host.local);
  await engine.refresh(['cafeteria']);
  assert.deepEqual(engine.staleModules(['cafeteria']), []);
  server.state = seedServer();
  server.rev = 1;
  engine.noteRev(1);
  assert.deepEqual(engine.staleModules(['cafeteria']), ['cafeteria']);
  await engine.refresh(['cafeteria']);
  assert.equal(host.local.cafeteria.sales.length, 2);
});

console.log(`\n${passed} réussi(s), 0 échec(s)`);
