/**
 * ─── N'envoyer que ce qui a changé dans l'état partagé Cafétéria / Lavage ─────
 *
 *  LE PROBLÈME CORRIGÉ ICI — mesuré le 2026-12-02 sur la base réelle
 *  La ligne `biz_store` pèse 6 220 ko et `biz_store_save` la réécrivait EN
 *  ENTIER à chaque modification : 6 097 ms de MOYENNE, 7 312 ms au pire, pour
 *  un `statement_timeout` de 8 s — 91 % du budget. La ligne portait
 *  `rev = 19138` : ~19 000 réécritures complètes, ~119 Go d'écritures.
 *
 *  Décomposition de ces 6 secondes (transaction annulée, données intactes) :
 *    réécriture de la ligne, TOAST intact ............ 178 ms
 *    construire un jsonb de 6,2 Mo et l'écrire ....... 324 ms
 *  L'écriture en base ne coûte donc que ~0,3 s : les ~6 s restantes étaient le
 *  TRANSPORT des 6,2 Mo et leur analyse par PostgREST. Le poids de l'envoi est
 *  le problème — pas la base, pas la forme des données.
 *
 *  C'est exactement la panne que `bizProducts.ts` décrit déjà, quand le blob ne
 *  pesait que 665 ko : « Créer un produit de 800 octets envoyait donc 665 Ko…
 *  au-delà de huit secondes la requête était abandonnée ». Le blob a depuis
 *  été multiplié par 9,4.
 *
 *  CE QUE FAIT CE MODULE
 *  Il compare l'état à envoyer à celui que le serveur a DÉJÀ (la base du
 *  delta), et n'en garde que les différences : les lignes changées, les `id`
 *  retirés, les réglages modifiés. Ajouter une vente de Lavage envoie ~800
 *  octets au lieu de 6 369 071.
 *
 *  CE QU'IL NE FAIT PAS — et c'est volontaire
 *  Aucune règle de fusion. `bizSync.ts` prévient : « Une seconde
 *  implémentation finirait par diverger ». L'arbitrage par horodatage (`_upd`)
 *  et les pierres tombales restent donc là-bas, seuls. Ici on ne fait que
 *  CONSTATER des différences, et le serveur ne fait que les appliquer.
 *
 *  LES TROIS GARDE-FOUS
 *   1. Pas de base connue → `null` : l'appelant fait un envoi COMPLET.
 *   2. Une clé de module que ce fichier ne connaît pas a changé → `null`
 *      aussi. Ajouter une collection à `ModuleState` sans l'ajouter à
 *      `MERGE_COLLECTIONS` ne peut donc PAS la faire disparaître en silence :
 *      on retombe sur l'envoi complet, qui la porte forcément.
 *   3. Un delta qui ne fait plus économiser grand-chose → `null` : au-delà de
 *      la moitié de l'état, autant tout envoyer et garder le chemin simple.
 *
 *  `counts` est l'attendu que le serveur doit reproduire ; l'appelant compare,
 *  et refait un envoi complet au moindre écart. Un delta mal calculé se répare
 *  ainsi tout seul au lieu de corrompre l'état sans bruit.
 * ──────────────────────────────────────────────────────────────────────────────
 */
import { BizState, ModuleKey } from './bizConfig';
import { MERGE_COLLECTIONS, MODULE_KEYS } from './bizSync';

/** Réglages d'une partie qui n'ont pas d'`id` : remplacés en bloc, pas fusionnés. */
export const SCALAR_KEYS = [
  'posPinned', 'posPinnedUpd',
  'avgCostEnabled', 'avgCostEnabledUpd',
  'rappelConfig', 'rappelConfigUpd',
] as const;

/** Clés de module que ce fichier sait traiter. Toute autre ⇒ envoi complet. */
const KNOWN_KEYS = new Set<string>([
  ...MERGE_COLLECTIONS as unknown as string[],
  ...SCALAR_KEYS,
  'deletedIds',
]);

export interface BizDelta {
  /** module → collection → lignes à remplacer par `id`. */
  upserts: Record<string, Record<string, any[]>>;
  /** module → `id` retirés + pierres tombales à fusionner. */
  deletes: Record<string, { ids: string[]; tombstones: Record<string, string> }>;
  /** module → réglages sans `id`. */
  scalars: Record<string, Record<string, unknown>>;
}

export interface BizDeltaPlan {
  delta: BizDelta;
  /** Nombre de lignes transportées — pour le journal et la mesure. */
  rows: number;
  /** Poids approximatif de l'envoi, en octets. */
  bytes: number;
  /** Comptes attendus après application, que le serveur doit reproduire. */
  counts: Record<string, Record<string, number>>;
}

/** En dessous de ce poids, un envoi complet ne coûte rien : le ratio ne joue pas. */
const DELTA_WORTH_IT_FLOOR = 32 * 1024;

const asArray = (v: unknown): any[] => (Array.isArray(v) ? v : []);

/**
 * Deux lignes sont-elles identiques ? L'égalité de RÉFÉRENCE d'abord : l'état
 * est mis à jour de façon immuable, donc une ligne non touchée est littéralement
 * le même objet — c'est le cas courant, et il coûte O(1). La comparaison
 * sérialisée n'est là que pour rester CORRECT quand la base vient d'être
 * reparsée depuis le serveur (après un conflit) : sans elle, on enverrait des
 * lignes inchangées, jamais des lignes fausses.
 */
function sameRow(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    if (JSON.stringify(a) === JSON.stringify(b)) return true;
    // Même contenu, clés dans un autre ordre : Postgres (jsonb) range les clés
    // à sa façon, l'application dans l'ordre où elle les écrit. Une ligne
    // saisie sur ce poste puis relue du serveur était donc jugée « changée »
    // et renvoyée après CHAQUE relecture — toutes les ventes de la journée,
    // à chaque nouvelle vente. La comparaison à clés triées ne tourne que
    // lorsque la première a échoué : quelques lignes, jamais tout l'état.
    return JSON.stringify(a, sortedKeys) === JSON.stringify(b, sortedKeys);
  } catch { return false; }
}

/** `JSON.stringify` à clés triées — mêmes règles que JSON, ordre des clés ignoré. */
function sortedKeys(_key: string, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(value as object).sort()) out[k] = (value as any)[k];
  return out;
}

/** Comptes par collection, en miroir EXACT de la règle du serveur (tout tableau). */
function countsOf(state: BizState, modules: readonly ModuleKey[] = MODULE_KEYS): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const mod of modules) {
    const m = (state as any)?.[mod];
    if (!m || typeof m !== 'object') continue;
    const per: Record<string, number> = {};
    for (const [key, value] of Object.entries(m)) {
      if (Array.isArray(value)) per[key] = value.length;
    }
    out[mod] = per;
  }
  return out;
}

/**
 * Le delta entre l'état que le serveur porte déjà (`baseline`) et celui qu'on
 * veut enregistrer (`next`). `null` ⇒ l'appelant doit faire un envoi COMPLET.
 *
 * `modules` limite le delta — et les comptes attendus — aux parties dont la
 * base est connue. Une partie hors de cette liste n'est ni comparée ni
 * envoyée : le serveur n'y touche pas, et ses comptes ne sont pas vérifiés.
 */
export function computeBizDelta(
  baseline: BizState | null | undefined,
  next: BizState,
  modules: readonly ModuleKey[] = MODULE_KEYS,
): BizDeltaPlan | null {
  if (!baseline || !next) return null;

  const delta: BizDelta = { upserts: {}, deletes: {}, scalars: {} };
  let rows = 0;

  for (const mod of modules) {
    const base = (baseline as any)?.[mod];
    const curr = (next as any)?.[mod];
    if (!curr || typeof curr !== 'object') return null;      // forme inattendue
    if (!base || typeof base !== 'object') return null;

    // Garde-fou 2 : une clé inconnue qui a changé ⇒ envoi complet.
    for (const key of new Set([...Object.keys(base), ...Object.keys(curr)])) {
      if (KNOWN_KEYS.has(key)) continue;
      if (!sameRow(base[key], curr[key])) return null;
    }

    const upserts: Record<string, any[]> = {};
    const removedIds: string[] = [];

    for (const coll of MERGE_COLLECTIONS) {
      const baseRows = asArray(base[coll]);
      const currRows = asArray(curr[coll]);
      if (baseRows === currRows) continue;

      const byId = new Map<string, any>();
      for (const row of baseRows) if (row?.id) byId.set(row.id, row);

      const changed: any[] = [];
      const seen = new Set<string>();
      for (const row of currRows) {
        if (!row?.id) {
          // Une ligne sans `id` ne peut pas être adressée par le serveur.
          return null;
        }
        seen.add(row.id);
        const before = byId.get(row.id);
        if (before === undefined || !sameRow(before, row)) changed.push(row);
      }
      for (const id of byId.keys()) if (!seen.has(id)) removedIds.push(id);

      if (changed.length) { upserts[coll] = changed; rows += changed.length; }
    }

    // Pierres tombales NOUVELLES ou rafraîchies. Celles que `mergeModuleState`
    // a élaguées ne sont pas renvoyées : une tombale périmée qui survit côté
    // serveur est inoffensive — `mergeRows` garde toujours une ligne réécrite
    // APRÈS sa suppression, donc elle ne peut pas effacer du travail vivant.
    const baseTombs = (base.deletedIds || {}) as Record<string, string>;
    const currTombs = (curr.deletedIds || {}) as Record<string, string>;
    const tombstones: Record<string, string> = {};
    for (const [id, at] of Object.entries(currTombs)) {
      if (baseTombs[id] !== at) tombstones[id] = at;
    }

    if (removedIds.length || Object.keys(tombstones).length) {
      delta.deletes[mod] = { ids: removedIds, tombstones };
      rows += removedIds.length;
    }
    if (Object.keys(upserts).length) delta.upserts[mod] = upserts;

    const scalars: Record<string, unknown> = {};
    for (const key of SCALAR_KEYS) {
      if (!sameRow(base[key], curr[key])) scalars[key] = curr[key];
    }
    if (Object.keys(scalars).length) delta.scalars[mod] = scalars;
  }

  let bytes = 0;
  try { bytes = JSON.stringify(delta).length; } catch { return null; }

  // Garde-fou 3 : un delta qui n'économise plus la moitié de l'envoi n'a pas
  // d'intérêt — autant tout envoyer et garder le chemin simple.
  //
  // Le seuil ne s'applique qu'au-dessus de ce plancher : en dessous, l'envoi
  // complet ne coûte de toute façon rien (le problème mesuré portait sur
  // 6 220 ko), et ne pas brancher ailleurs sous le plancher évite que le
  // chemin suivi en production diffère de celui que les tests exercent.
  //
  // Le poids de l'état complet n'est calculé que lorsqu'il peut changer le
  // verdict : un delta de `bytes` octets ne peut dépasser la moitié d'un
  // état d'au moins DELTA_WORTH_IT_FLOOR octets que si `bytes` dépasse la
  // moitié du plancher. Sérialiser 6 Mo à CHAQUE vente pour comparer à un
  // delta de 800 octets coûtait un gel de l'écran à chaque encaissement.
  if (bytes > DELTA_WORTH_IT_FLOOR / 2) {
    let fullBytes = 0;
    try {
      for (const mod of modules) fullBytes += JSON.stringify((next as any)?.[mod] ?? null).length;
    } catch { return null; }
    if (fullBytes >= DELTA_WORTH_IT_FLOOR && bytes > fullBytes / 2) return null;
  }

  return { delta, rows, bytes, counts: countsOf(next, modules) };
}

/** Le delta ne change RIEN : aucune ligne, aucune suppression, aucun réglage. */
export function isEmptyDelta(plan: BizDeltaPlan): boolean {
  return !Object.keys(plan.delta.upserts).length
    && !Object.keys(plan.delta.deletes).length
    && !Object.keys(plan.delta.scalars).length;
}

/**
 * Le serveur a-t-il reproduit EXACTEMENT les comptes attendus ? Sinon
 * l'appelant refait un envoi complet : c'est ce qui empêche un delta mal
 * calculé de s'installer en silence.
 */
export function countsMatch(
  expected: Record<string, Record<string, number>>,
  actual: unknown,
): boolean {
  if (!actual || typeof actual !== 'object') return false;
  const got = actual as Record<string, Record<string, number>>;
  for (const [mod, colls] of Object.entries(expected)) {
    const mine = got[mod];
    if (!mine || typeof mine !== 'object') return false;
    for (const [coll, n] of Object.entries(colls)) {
      if (mine[coll] !== n) return false;
    }
  }
  return true;
}
