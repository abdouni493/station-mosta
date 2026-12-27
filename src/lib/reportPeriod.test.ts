/**
 *   npx tsx src/lib/reportPeriod.test.ts
 */
import assert from 'node:assert/strict';
import { last24h, rangeOf, draftError, boundLabel, boundFileLabel } from './reportPeriod';
import { within } from './period';

const now = new Date(2026, 0, 1, 9, 5, 30);   // à cheval sur l'année
const d = last24h(now);
assert.deepEqual(rangeOf(d), { from: '2025-12-31T09:05', to: '2026-01-01T09:05' });
assert.equal(draftError(d), null);

const r = rangeOf(d);
const ago = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();
assert.equal(within(ago(0), r.from, r.to), true, 'une vente à l’instant compte');
assert.equal(within(ago(23.9), r.from, r.to), true);
assert.equal(within(ago(24.1), r.from, r.to), false, 'plus de 24 h : hors période');

assert.deepEqual(rangeOf({ ...d, useTime: false }), { from: '2025-12-31', to: '2026-01-01' });
assert.ok(draftError({ ...d, from: '' }));
assert.ok(draftError({ ...d, from: '2026-01-02' }));
assert.ok(draftError({ ...d, from: '2026-01-01', fromTime: '10:00' }));
assert.equal(draftError({ ...d, from: '2026-01-01', to: '2026-01-01', useTime: false }), null, 'une seule journée');

assert.equal(boundLabel('2026-12-27T14:30'), '27/12/2026 14:30');
assert.equal(boundLabel('2026-12-27'), '27/12/2026');
assert.equal(boundFileLabel('2026-12-27T14:30'), '2026-12-27_14h30');
console.log('✓ reportPeriod — 24 dernières heures, bornes et libellés');
