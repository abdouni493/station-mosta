/**
 * ─── Fusion de l'état partagé des parties (Cafétéria / Lavage) ─────────────────
 *
 *  LE PROBLÈME QUE CE FICHIER RÈGLE
 *  Les parties commerciales vivent dans UNE ligne JSON (`biz_store`). Chaque
 *  poste gardait sa copie complète en mémoire et la RÉÉCRIVAIT en entier :
 *
 *    • au démarrage, la copie du serveur ÉCRASAIT la copie locale — un produit
 *      créé puis suivi d'un rafraîchissement (avant que l'envoi différé de
 *      800 ms soit parti) disparaissait définitivement ;
 *    • deux postes ouverts en même temps s'effaçaient mutuellement : le poste B
 *      enregistrait sa copie — vieille de dix minutes — et le produit créé par
 *      le poste A n'existait plus.
 *
 *  CE QUE FAIT CE MODULE
 *  Deux états ne s'écrasent plus : ils FUSIONNENT, ligne par ligne.
 *
 *    1. Chaque écriture locale horodate la ligne touchée (`_upd`).
 *    2. La fusion réunit les deux côtés par `id` ; sur une ligne présente des
 *       deux côtés, c'est l'horodatage le plus récent qui gagne.
 *    3. Une suppression laisse une PIERRE TOMBALE (`deletedIds`) — sinon la
 *       fusion ferait revenir tout ce qui vient d'être supprimé. Une ligne
 *       modifiée APRÈS sa suppression ailleurs est conservée (la modification
 *       la plus récente fait foi).
 *
 *  Résultat : plus rien de ce qui a été créé ne peut être perdu par une simple
 *  course entre deux postes ou entre le local et le serveur.
 * ──────────────────────────────────────────────────────────────────────────────
 */
import { BizState, ModuleKey, ModuleState, BizCollection } from './bizConfig';
import { EMPTY_MODULE } from './bizSeed';

/** Champ posé sur chaque ligne écrite localement : quand elle a été touchée. */
export const STAMP = '_upd';

/** Parties réellement présentes dans l'état courant. */
export const MODULE_KEYS: ModuleKey[] = ['cafeteria', 'lavage'];

/** Collections fusionnées ligne par ligne (toutes portent un `id`). */
export const MERGE_COLLECTIONS: BizCollection[] = [
  'categories', 'marques', 'roles', 'products', 'purchases', 'sales',
  'clients', 'suppliers', 'workers', 'expenses', 'caisse', 'productions',
  'fiches', 'comptoir', 'destructions', 'reparations', 'sessions', 'payRequests',
  'inventaires', 'messageTemplates', 'rappels',
];

/** Une pierre tombale plus vieille que ça ne sert plus à rien : on l'oublie. */
const TOMBSTONE_TTL_DAYS = 60;

/** État d'une partie augmenté des méta-données de fusion. */
export interface SyncMeta {
  /** id supprimé → date ISO de la suppression. */
  deletedIds?: Record<string, string>;
  /** Horodatage du dernier changement d'ordre des accès rapides du POS. */
  posPinnedUpd?: string;
  /** Horodatage du dernier basculement de l'option « coût moyen pondéré ». */
  avgCostEnabledUpd?: string;
  /** Horodatage du dernier réglage des délais de rappel client. */
  rappelConfigUpd?: string;
}

export type SyncModuleState = ModuleState & SyncMeta;

export const nowIso = (): string => new Date().toISOString();

/** Pose l'horodatage d'écriture sur une ligne (copie — jamais de mutation). */
export function stampItem<T extends object>(item: T, at: string = nowIso()): T {
  return { ...(item as any), [STAMP]: at } as T;
}

/**
 * Horodatage d'ÉCRITURE d'une ligne : c'est lui qui départage deux versions.
 * `createdAt` / `date` n'en font pas partie — ils ne bougent pas quand la ligne
 * est modifiée, ils ne disent donc rien de la fraîcheur d'une version.
 */
function writeStamp(item: any): string {
  return (item && (item[STAMP] || item.updatedAt)) || '';
}

/**
 * Horodatage d'AFFICHAGE : sert uniquement à remettre la liste fusionnée dans
 * l'ordre habituel de l'application (le plus récent en tête).
 */
function sortStamp(item: any): string {
  return (item && (item[STAMP] || item.updatedAt || item.createdAt || item.date)) || '';
}

/** Des deux versions d'une même ligne, garde la plus récemment écrite (égalité → `a`). */
function pickNewer<T>(a: T, b: T): T {
  return writeStamp(b) > writeStamp(a) ? b : a;
}

/** Réunit deux registres de suppressions en gardant la date la plus récente. */
function mergeTombstones(
  a: Record<string, string> = {},
  b: Record<string, string> = {},
): Record<string, string> {
  const out: Record<string, string> = { ...a };
  for (const [id, at] of Object.entries(b)) {
    if (!out[id] || at > out[id]) out[id] = at;
  }
  return out;
}

/** Oublie les suppressions trop anciennes pour que le blob ne gonfle pas. */
function pruneTombstones(tombs: Record<string, string>): Record<string, string> {
  const limit = new Date(Date.now() - TOMBSTONE_TTL_DAYS * 86_400_000).toISOString();
  const out: Record<string, string> = {};
  for (const [id, at] of Object.entries(tombs)) if (at >= limit) out[id] = at;
  return out;
}

const asArray = (v: unknown): any[] => (Array.isArray(v) ? v : []);

/**
 * Fusionne DEUX listes de lignes portant un `id` — le cœur de la fusion, isolé
 * parce qu'il sert à deux endroits : au blob JSON complet (`mergeModuleState`)
 * et aux produits, qui ont désormais leur propre table (`bizProducts.ts`). Une
 * seconde implémentation finirait par diverger, et les deux copies d'un même
 * produit ne se départageraient plus de la même façon.
 *
 * `base` gagne à égalité d'horodatage : on lui passe toujours le côté LOCAL.
 */
export function mergeRows<T extends { id: string }>(
  base: T[],
  incoming: T[],
  tombstones: Record<string, string> = {},
): T[] {
  const map = new Map<string, T>();
  for (const item of asArray(base)) if (item?.id) map.set(item.id, item);
  for (const item of asArray(incoming)) {
    if (!item?.id) continue;
    const prev = map.get(item.id);
    map.set(item.id, prev ? pickNewer(prev, item) : item);
  }

  return [...map.values()]
    // Une ligne supprimée ne revient que si elle a été modifiée APRÈS coup.
    .filter(item => {
      const killedAt = tombstones[(item as any).id];
      return !killedAt || writeStamp(item) > killedAt;
    })
    .sort((x, y) => {
      const sx = sortStamp(x), sy = sortStamp(y);
      return sx === sy ? 0 : sx > sy ? -1 : 1;   // le plus récent en tête
    });
}

/**
 * Fusionne DEUX états d'une même partie.
 *
 * `base` est le côté qui gagne à égalité — on lui passe toujours l'état LOCAL,
 * pour qu'une ligne tout juste créée ici ne puisse jamais être effacée par une
 * copie du serveur qui ne la connaît pas encore.
 */
export function mergeModuleState(base: SyncModuleState, incoming: SyncModuleState): SyncModuleState {
  const tombs = pruneTombstones(mergeTombstones(base.deletedIds, incoming.deletedIds));
  const out: any = { ...EMPTY_MODULE(), ...base };

  for (const coll of MERGE_COLLECTIONS) {
    out[coll] = mergeRows(asArray(base[coll]), asArray(incoming[coll]), tombs);
  }

  // Ordre des accès rapides du point de vente : une simple valeur, le dernier
  // qui l'a réglée l'emporte.
  const basePin = base.posPinnedUpd || '';
  const inPin = incoming.posPinnedUpd || '';
  if (inPin > basePin) {
    out.posPinned = asArray(incoming.posPinned);
    out.posPinnedUpd = inPin;
  } else {
    out.posPinned = asArray(base.posPinned);
    if (basePin) out.posPinnedUpd = basePin;
  }

  // Option « coût moyen pondéré » : même règle, le dernier réglage l'emporte.
  const baseAvg = base.avgCostEnabledUpd || '';
  const inAvg = incoming.avgCostEnabledUpd || '';
  if (inAvg > baseAvg) {
    out.avgCostEnabled = !!incoming.avgCostEnabled;
    out.avgCostEnabledUpd = inAvg;
  } else {
    out.avgCostEnabled = !!base.avgCostEnabled;
    if (baseAvg) out.avgCostEnabledUpd = baseAvg;
  }

  // Délais de rappel des clients : un réglage sans id, donc départagé par son
  // propre horodatage — comme les accès rapides et le coût moyen ci-dessus.
  const baseRap = base.rappelConfigUpd || '';
  const inRap = incoming.rappelConfigUpd || '';
  if (inRap > baseRap) {
    out.rappelConfig = incoming.rappelConfig;
    out.rappelConfigUpd = inRap;
  } else {
    out.rappelConfig = base.rappelConfig;
    if (baseRap) out.rappelConfigUpd = baseRap;
  }

  out.deletedIds = tombs;
  return out as SyncModuleState;
}

/** Réglages de partie : une valeur, et l'horodatage qui la départage. */
const SETTINGS: [string, string][] = [
  ['posPinned', 'posPinnedUpd'],
  ['avgCostEnabled', 'avgCostEnabledUpd'],
  ['rappelConfig', 'rappelConfigUpd'],
];

/**
 * Premier chargement d'une partie : ses réglages locaux qui n'ont PAS
 * d'horodatage ne sont que des valeurs par défaut — le poste ne garde plus de
 * copie complète de la partie d'une ouverture à l'autre. Quand le serveur n'en
 * a pas non plus (réglage ancien, enregistré avant les horodatages),
 * `mergeModuleState` donnerait l'égalité au local, et ses valeurs par défaut
 * effaceraient le réglage du serveur (coût moyen désactivé, accès rapides du
 * point de vente vidés) au premier envoi. Ici, c'est le serveur qui fait foi.
 *
 * Un réglage changé sur ce poste est horodaté : il reste départagé comme
 * avant. Rien de changé : `merged` lui-même est rendu.
 */
export function adoptServerSettings(
  merged: SyncModuleState,
  local: SyncModuleState | null | undefined,
  remote: SyncModuleState | null | undefined,
): SyncModuleState {
  if (!remote) return merged;
  let out: any = null;
  for (const [key, upd] of SETTINGS) {
    if ((local as any)?.[upd] || (remote as any)[upd]) continue;
    const value = key === 'posPinned' ? asArray((remote as any).posPinned) : (remote as any)[key];
    const current = (merged as any)[key];
    if (value === current) continue;
    if (key === 'posPinned' && Array.isArray(current) && current.length === value.length
      && current.every((x: unknown, i: number) => x === value[i])) continue;
    if (!out) out = { ...merged };
    out[key] = value;
  }
  return (out || merged) as SyncModuleState;
}

/**
 * Réutilise tout ce que la fusion n'a PAS changé.
 *
 * `mergeModuleState` rend toujours un objet neuf, avec des tableaux neufs et
 * retriés — même quand rien n'a bougé. Chaque relecture du serveur produisait
 * donc un état « différent » : tout l'écran de la partie se recalculait
 * (stocks, rapports, caisse…) pour un résultat identique, à chaque
 * enregistrement de n'importe quel poste.
 *
 * Ici, une collection dont les lignes sont les MÊMES objets, dans le même
 * ordre, reprend l'ancien tableau ; une partie sans aucun changement rend
 * `base` lui-même. Les écrans ne se recalculent plus que pour ce qui a
 * réellement changé, et un état inchangé ne provoque aucun rendu.
 */
export function shareUnchanged(base: SyncModuleState, merged: SyncModuleState): SyncModuleState {
  if (base === merged) return base;
  const out: any = { ...merged };
  let same = true;
  const keys = new Set([...Object.keys(base || {}), ...Object.keys(merged || {})]);
  for (const key of keys) {
    const a = (base as any)?.[key];
    const b = (merged as any)?.[key];
    if (a === b) continue;
    if (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i])) {
      out[key] = a;
      continue;
    }
    // Une option absente vaut « désactivée » : `!!undefined === false`.
    if (key === 'avgCostEnabled' && !!a === !!b) {
      out[key] = a;
      continue;
    }
    if (key === 'deletedIds' && sameRecord(a, b)) {
      out[key] = a;
      continue;
    }
    // Petits réglages (ordre des accès rapides, délais de rappel…) — jamais
    // les collections : leurs lignes inchangées sont déjà les mêmes objets.
    if (!COLLECTION_KEYS.has(key) && a && b && typeof a === 'object' && typeof b === 'object'
      && Array.isArray(a) === Array.isArray(b)) {
      try {
        if (JSON.stringify(a) === JSON.stringify(b)) { out[key] = a; continue; }
      } catch { /* non sérialisable : considéré comme changé */ }
    }
    same = false;
  }
  return same ? base : (out as SyncModuleState);
}

const COLLECTION_KEYS = new Set<string>(MERGE_COLLECTIONS as unknown as string[]);

function sameRecord(a: unknown, b: unknown): boolean {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  for (const k of ka) if ((a as any)[k] !== (b as any)[k]) return false;
  return true;
}

/** Fusion d'une partie qui réutilise tout ce qui n'a pas changé (voir `shareUnchanged`). */
export function mergeModuleShared(base: SyncModuleState, incoming: SyncModuleState): SyncModuleState {
  return shareUnchanged(base, mergeModuleState(base, incoming));
}

/** Fusionne deux états complets (toutes les parties). */
export function mergeBizState(base: BizState, incoming: BizState | null | undefined): BizState {
  if (!incoming) return base;
  const out: any = {};
  for (const key of MODULE_KEYS) {
    out[key] = mergeModuleState(
      (base?.[key] || EMPTY_MODULE()) as SyncModuleState,
      (incoming?.[key] || EMPTY_MODULE()) as SyncModuleState,
    );
  }
  return out as BizState;
}

/**
 * Toutes les lignes de l'état, à plat — sert à vérifier qu'une création est
 * bien arrivée jusqu'au serveur.
 */
export function hasItem(state: BizState | null | undefined, module: ModuleKey, coll: BizCollection, id: string): boolean {
  const list = (state as any)?.[module]?.[coll];
  return Array.isArray(list) && list.some((x: any) => x?.id === id);
}
