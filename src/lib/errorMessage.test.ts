/**
 * ─── « Erreur inconnue » ne doit plus masquer une cause connue ─────────────────
 *
 * supabase-js rend ses erreurs sous forme d'OBJETS `{ message, code, … }`,
 * jamais d'`Error`. Le démarrage les transformait toutes en « Erreur
 * inconnue ». Ce test verrouille le vrai message pour chaque forme rencontrée.
 *
 *   npx tsx src/lib/errorMessage.test.ts
 * ──────────────────────────────────────────────────────────────────────────────
 */
import { errorMessage } from './errorMessage';

let passed = 0, failed = 0;
const check = (label: string, ok: boolean) => {
  if (ok) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}`); }
};

check('Error → son message', errorMessage(new Error('Backend cooling down')) === 'Backend cooling down');
check('objet PostgREST → message + code',
  errorMessage({ message: 'canceling statement due to statement timeout', code: '57014', details: null, hint: null })
    === 'canceling statement due to statement timeout (57014)');
check('coupure réseau rendue par postgrest-js → message conservé',
  errorMessage({ message: 'TimeoutError: Le serveur n\'a pas répondu en 8 s', details: '', hint: '', code: '' })
    === 'TimeoutError: Le serveur n\'a pas répondu en 8 s');
check('code déjà dans le message → pas répété',
  errorMessage({ message: 'PGRST202 missing', code: 'PGRST202' }) === 'PGRST202 missing');
check('objet sans message mais avec détails → détails', errorMessage({ details: 'row too big' }) === 'row too big');
check('objet avec seulement un code → le code', errorMessage({ code: '42501' }) === 'code 42501');
check('chaîne → elle-même', errorMessage('réseau coupé') === 'réseau coupé');
check('rien d\'exploitable → Erreur inconnue', errorMessage(undefined) === 'Erreur inconnue'
  && errorMessage({}) === 'Erreur inconnue' && errorMessage('') === 'Erreur inconnue');

console.log(`\n${passed} réussi(s), ${failed} échec(s)`);
if (failed) process.exit(1);
