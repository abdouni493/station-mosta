/**
 * Le delta décide ce qui part vers le serveur. S'il se trompe, de la donnée
 * financière (ventes, réparations) disparaît sans bruit. Ces cas verrouillent
 * donc les trois garde-fous autant que le calcul lui-même.
 */
import assert from 'node:assert/strict';
import { computeBizDelta, countsMatch } from './bizDelta';

const mod = (partial: Record<string, unknown> = {}) => ({ sales: [], reparations: [], ...partial });
const state = (lavage: Record<string, unknown> = {}, cafeteria: Record<string, unknown> = {}) =>
  ({ lavage: mod(lavage), cafeteria: mod(cafeteria) }) as any;

const A = { id: 'a', total: 10, _upd: '2026-12-01T10:00:00Z' };
const B = { id: 'b', total: 20, _upd: '2026-12-01T11:00:00Z' };

// 1. Aucune base connue ⇒ envoi complet.
assert.equal(computeBizDelta(null, state()), null);
assert.equal(computeBizDelta(undefined, state()), null);

// 2. Rien n'a changé ⇒ delta vide (le serveur ne fera qu'incrémenter la rev).
{
  const s = state({ sales: [A] });
  const plan = computeBizDelta(s, s)!;
  assert.ok(plan);
  assert.equal(plan.rows, 0);
  assert.deepEqual(plan.delta.upserts, {});
  assert.deepEqual(plan.delta.deletes, {});
  assert.deepEqual(plan.delta.scalars, {});
}

// 3. Une vente ajoutée ⇒ ELLE SEULE part, pas la liste entière.
{
  const before = state({ sales: [A] });
  const after = state({ sales: [B, A] });            // A est le MÊME objet
  const plan = computeBizDelta(before, after)!;
  assert.equal(plan.rows, 1);
  assert.deepEqual(plan.delta.upserts.lavage.sales, [B]);
  assert.equal(plan.delta.upserts.cafeteria, undefined);
}

// 4. Une ligne modifiée part ; les inchangées non.
{
  const before = state({ sales: [A, B] });
  const edited = { ...A, total: 99 };
  const after = state({ sales: [edited, B] });
  const plan = computeBizDelta(before, after)!;
  assert.deepEqual(plan.delta.upserts.lavage.sales, [edited]);
}

// 5. Une ligne identique mais reparsée (après conflit) ne part pas : la
//    comparaison sérialisée rattrape la perte d'égalité de référence.
{
  const before = state({ sales: [A] });
  const after = state({ sales: [JSON.parse(JSON.stringify(A))] });
  const plan = computeBizDelta(before, after)!;
  assert.deepEqual(plan.delta.upserts, {});
}

// 6. Une suppression envoie l'`id`, pas la liste.
{
  const before = state({ sales: [A, B] });
  const after = state({ sales: [A] });
  const plan = computeBizDelta(before, after)!;
  assert.deepEqual(plan.delta.deletes.lavage.ids, ['b']);
}

// 7. Une pierre tombale neuve part ; une inchangée non.
{
  const before = state({ sales: [], deletedIds: { old: '2026-01-01T00:00:00Z' } });
  const after = state({ sales: [], deletedIds: { old: '2026-01-01T00:00:00Z', fresh: '2026-12-02T00:00:00Z' } });
  const plan = computeBizDelta(before, after)!;
  assert.deepEqual(plan.delta.deletes.lavage.tombstones, { fresh: '2026-12-02T00:00:00Z' });
}

// 8. Un réglage sans `id` part en bloc, avec son horodatage.
{
  const before = state({ posPinned: ['x'], posPinnedUpd: '2026-12-01T00:00:00Z' });
  const after = state({ posPinned: ['x', 'y'], posPinnedUpd: '2026-12-02T00:00:00Z' });
  const plan = computeBizDelta(before, after)!;
  assert.deepEqual(plan.delta.scalars.lavage, {
    posPinned: ['x', 'y'], posPinnedUpd: '2026-12-02T00:00:00Z',
  });
}

// 9. GARDE-FOU : une clé que bizDelta ne connaît pas a changé ⇒ envoi complet.
//    Sans ça, ajouter une collection à ModuleState la ferait disparaître.
{
  const before = state({ sales: [] });
  const after = state({ sales: [], nouvelleCollection: [{ id: 'z' }] });
  assert.equal(computeBizDelta(before, after), null);
}

// 10. GARDE-FOU : une ligne sans `id` n'est pas adressable ⇒ envoi complet.
{
  const before = state({ sales: [] });
  const after = state({ sales: [{ total: 5 } as any] });
  assert.equal(computeBizDelta(before, after), null);
}

// 11. GARDE-FOU : au-dessus du plancher, un delta qui n'économise plus la
//     moitié de l'envoi ⇒ envoi complet. Ici tout est neuf, donc delta ≈ tout.
{
  const before = state({ sales: [] });
  const many = Array.from({ length: 300 }, (_, i) => ({ id: 'n' + i, blob: 'x'.repeat(200) }));
  const after = state({ sales: many });
  assert.ok(JSON.stringify(after).length > 32 * 1024, 'le cas doit dépasser le plancher');
  assert.equal(computeBizDelta(before, after), null);
}

// 11b. Sous le plancher, le delta reste utilisé : un seul chemin en production
//      comme dans les tests.
{
  const before = state({ sales: [A] });
  const plan = computeBizDelta(before, state({ sales: [B, A] }))!;
  assert.ok(plan, 'petit état : le delta reste calculé');
  assert.deepEqual(plan.delta.upserts.lavage.sales, [B]);
}

// 12. Les comptes attendus couvrent TOUT tableau, comme la règle du serveur.
{
  const plan = computeBizDelta(state({ sales: [A] }), state({ sales: [A, B], posPinned: ['p'] }))!;
  assert.equal(plan.counts.lavage.sales, 2);
  assert.equal(plan.counts.lavage.posPinned, 1);
  assert.equal(plan.counts.cafeteria.sales, 0);
}

// 13. La vérification des comptes accepte l'exact et refuse l'écart — c'est
//     elle qui déclenche la réécriture complète corrective.
{
  const expected = { lavage: { sales: 2 }, cafeteria: { sales: 0 } };
  assert.equal(countsMatch(expected, { lavage: { sales: 2 }, cafeteria: { sales: 0 } }), true);
  assert.equal(countsMatch(expected, { lavage: { sales: 3 }, cafeteria: { sales: 0 } }), false);
  assert.equal(countsMatch(expected, { lavage: { sales: 2 } }), false);
  assert.equal(countsMatch(expected, null), false);
  assert.equal(countsMatch(expected, 'nope'), false);
}

// 14. Un simple changement d'ORDRE ne produit AUCUN delta.
//     C'est la propriété qui rend l'envoi de démarrage vide : `mergeModuleState`
//     retrie les collections, donc la comparaison textuelle de BizContext
//     échouait et renvoyait les 6,2 Mo complets à chaque ouverture. Le delta
//     compare par `id`, pas par position.
{
  const before = state({ sales: [A, B] });
  const after = state({ sales: [B, A] });        // mêmes objets, ordre inversé
  const plan = computeBizDelta(before, after)!;
  assert.ok(plan, 'un simple retri doit rester patchable');
  assert.equal(plan.rows, 0);
  assert.deepEqual(plan.delta.upserts, {});
  assert.deepEqual(plan.delta.deletes, {});
  assert.deepEqual(plan.delta.scalars, {});
}

console.log('PASS biz delta: additions, edits, deletions, tombstones, scalars, reordering, count verification and the three full-save guards');
