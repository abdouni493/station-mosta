/**
 * ─── La fenêtre d'un rapport sait lire l'HEURE ─────────────────────────────────
 * Les Rapports d'une partie permettent de borner la période à la minute
 * (ex. le service du soir : 18:00 → 23:30). Ces cas verrouillent les deux
 * promesses de `within` :
 *   • une borne SANS heure se lit exactement comme avant — la journée entière ;
 *   • une borne AVEC heure se referme à la minute demandée, celle-ci incluse.
 *   npx tsx src/lib/periodClock.test.ts
 */
import assert from 'node:assert/strict';
import { within } from './period';

const at = (h: string) => new Date(`2026-12-04T${h}`).toISOString();

// 1. Sans heure : rien ne change — la journée de fin est couverte en entier.
{
  assert.equal(within('2026-12-04T08:00:00Z', '2026-12-04', '2026-12-04'), true);
  assert.equal(within('2026-12-04T23:30:00Z', '2026-12-04', '2026-12-04'), true);
  assert.equal(within('2026-12-05T00:30:00Z', '2026-12-04', '2026-12-04'), false);
}

// 2. Avec heure : la fenêtre se resserre, bornes incluses.
{
  const from = '2026-12-04T18:00', to = '2026-12-04T23:30';
  assert.equal(within(at('17:59'), from, to), false, 'avant le début');
  assert.equal(within(at('18:00'), from, to), true, 'la minute de début compte');
  assert.equal(within(at('21:15'), from, to), true, 'au milieu du service');
  assert.equal(within(at('23:30'), from, to), true, 'la minute de fin compte');
  assert.equal(within(at('23:30:59'), from, to), true, 'jusqu’à sa dernière seconde');
  assert.equal(within(at('23:31'), from, to), false, 'après la fin');
}

// 3. Une borne haute avec les secondes reste lue telle quelle.
{
  assert.equal(within(at('12:00:30'), '2026-12-04T00:00', '2026-12-04T12:00:00'), false);
  assert.equal(within(at('11:59:59'), '2026-12-04T00:00', '2026-12-04T12:00:00'), true);
}

// 4. Bornes vides : aucun filtrage, heure ou pas.
{
  assert.equal(within(at('03:00'), '', ''), true);
  assert.equal(within(at('03:00'), '', '2026-12-04T02:00'), false);
  assert.equal(within(at('03:00'), '2026-12-04T02:00', ''), true);
}

console.log('✓ period — bornes à l’heure et à la minute — 15 cas');
