/**
 * ─── Le message d'une erreur, QUELLE QUE SOIT SA FORME ─────────────────────────
 *
 * POURQUOI CE FICHIER EXISTE
 * L'écran affichait « Erreur de chargement : Erreur inconnue. Rechargez la
 * page. » — un message qui ne dit rien, alors que la cause était connue.
 *
 * supabase-js ne LÈVE PAS d'`Error` : il rend `{ data, error }`, où `error` est
 * un simple objet `{ message, details, hint, code }`. Même une coupure réseau
 * (délai dépassé, disjoncteur de lecture ouvert) y arrive sous cette forme.
 * Le code d'hydratation faisait `if (error) throw error;` puis
 * `err instanceof Error ? err.message : 'Erreur inconnue'` : tout échec de
 * lecture Supabase devenait donc « Erreur inconnue ».
 *
 * `errorMessage` rend le vrai message dans tous les cas — `Error`, objet
 * PostgREST, chaîne — et ne retombe sur « Erreur inconnue » que lorsqu'il
 * n'y a vraiment rien à dire.
 * ──────────────────────────────────────────────────────────────────────────────
 */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || err.name || 'Erreur inconnue';
  if (typeof err === 'string') return err.trim() || 'Erreur inconnue';
  if (err && typeof err === 'object') {
    const e = err as { message?: unknown; code?: unknown; details?: unknown; error_description?: unknown };
    const message = typeof e.message === 'string' ? e.message.trim()
      : typeof e.error_description === 'string' ? e.error_description.trim() : '';
    const code = typeof e.code === 'string' || typeof e.code === 'number' ? String(e.code).trim() : '';
    if (message) return code && !message.includes(code) ? `${message} (${code})` : message;
    if (typeof e.details === 'string' && e.details.trim()) return e.details.trim();
    if (code) return `code ${code}`;
  }
  return 'Erreur inconnue';
}
