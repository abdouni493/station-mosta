/**
 * ─── Business Modules Store ────────────────────────────────────────────────────
 * Store des parties commerciales (Cafétéria, Lavage & Vidange), tenu à part
 * des tables carburant de `AppContext`.
 *
 *   const biz = useBiz('cafeteria');
 *   biz.state.products; biz.add('products', {...}); await biz.flush();
 *
 * ─── POURQUOI LA CAFÉTÉRIA S'OUVRE MAINTENANT TOUT DE SUITE ────────────────────
 * Les deux parties tiennent dans UNE ligne JSON de 6,2 Mo, dont 5,4 Mo pour le
 * seul Lavage. Chaque poste la téléchargeait EN ENTIER à l'ouverture — en même
 * temps que le démarrage du carburant, qu'elle faisait échouer (« Erreur de
 * chargement : Erreur inconnue ») — puis de nouveau après CHAQUE
 * enregistrement de n'importe quel poste. Et à chaque modification, l'état
 * complet était sérialisé pour le navigateur, où il ne tenait même plus.
 *
 * Désormais (voir `src/lib/bizSyncEngine.ts`) :
 *   • chaque partie est lue SEULE — la Cafétéria pèse ~0,8 Mo ;
 *   • la partie à l'écran passe en premier ; les autres suivent en
 *     arrière-plan, une fois le carburant chargé, et seulement pour les profils
 *     qui en affichent quelque chose ;
 *   • un employé d'une partie ne télécharge jamais l'autre ;
 *   • un enregistrement n'envoie que les lignes changées de SA partie ;
 *   • une révision annoncée ne fait relire que les parties affichées ;
 *   • plus de copie complète dans le navigateur : seul un petit JOURNAL des
 *     modifications pas encore confirmées y est gardé, pour qu'une fermeture
 *     hors ligne ne perde rien.
 *
 * ─── CE QUI NE CHANGE PAS : AUCUNE CRÉATION NE SE PERD ─────────────────────────
 *   • FUSION, jamais d'écrasement — les deux côtés sont réunis ligne par ligne
 *     (`src/lib/bizSync.ts`), au chargement comme à l'écriture ;
 *   • contrôle de RÉVISION côté serveur : une écriture bâtie sur un état
 *     périmé est refusée, refusionnée, puis rejouée ;
 *   • les erreurs REMONTENT — `flush()` rend le verdict du serveur, et la
 *     création de produit garde un brouillon tant qu'il n'est pas bon ;
 *   • sans lecture réussie du serveur, RIEN n'est écrit.
 * ──────────────────────────────────────────────────────────────────────────────
 */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { BizState, ModuleKey, ModuleState, BizCollection, BizSession, BizProduct, MODULES } from '../lib/bizConfig';
import { emptyBizState, EMPTY_MODULE } from '../lib/bizSeed';
import {
  loadBizStoreModules, peekBizStoreRevStatus, saveBizStore, saveBizStoreDelta, subscribeTable,
} from '../lib/supabase';
import { loadBizSessions } from '../lib/bizSessions';
import {
  loadBizProducts, saveBizProducts, deleteBizProducts, mergeRemoteProducts,
  productsMissingFromRemote, ProductRowInput,
} from '../lib/bizProducts';
import {
  stampItem, nowIso, SyncModuleState, STAMP, MODULE_KEYS, MERGE_COLLECTIONS, mergeModuleState,
} from '../lib/bizSync';
import { purgeSeedRows, relinkOrphanRefs } from '../lib/bizSeedPurge';
import { BizSyncEngine, BizServer, BizEngineHost } from '../lib/bizSyncEngine';
import { errorMessage } from '../lib/errorMessage';
import { useAppState } from './AppContext';

/**
 * Ancienne copie COMPLÈTE de l'état dans le navigateur. Elle n'est plus
 * écrite : à 6 Mo elle dépassait le quota (l'écriture échouait à chaque
 * modification, après avoir coûté une sérialisation complète). Relue une
 * dernière fois au démarrage — si elle est récente, ce qu'elle porte de plus
 * que le serveur repart — puis effacée.
 */
const LEGACY_STORAGE_KEY = 'stationpro_biz_v1';
/** Journal des modifications pas encore confirmées par le serveur, une entrée par partie. */
const JOURNAL_PREFIX = 'stationpro_biz_pending_v1:';
/**
 * Au-delà, une copie locale n'est plus rejouée : le serveur oublie ses pierres
 * tombales au bout de 60 jours, une vieille copie ferait revenir des lignes
 * supprimées depuis.
 */
const LOCAL_COPY_MAX_AGE_MS = 30 * 86_400_000;

/**
 * Délai avant l'envoi d'une modification (regroupe les rafales de saisie).
 * Rien n'est risqué par l'attente : les flux critiques appellent `flush()`
 * explicitement, et la fermeture de la page envoie ce qui reste — et le garde
 * dans le journal local si l'envoi ne peut pas partir.
 */
const SAVE_DEBOUNCE_MS = 2_500;
/** Nouvel essai après un enregistrement en échec. */
const SAVE_RETRY_MS = 5_000;

/** Relecture d'une partie affichée après une révision annoncée par un autre poste. */
const FOCUS_REFRESH_DELAY_MS = 300;
/**
 * Écart maximal imposé entre deux relectures d'une même partie. L'écart réel
 * vaut deux fois la durée de la dernière lecture : sur une liaison lente, un
 * poste du Lavage ne passe pas son temps à retélécharger ses 5 Mo à chaque
 * vente de la Cafétéria.
 */
const MAX_REFRESH_GAP_MS = 20_000;
/** Relecture paresseuse d'une partie chargée mais pas à l'écran. */
const BACKGROUND_REFRESH_MS = 90_000;
/** Le chargement de fond attend la fin du démarrage du carburant — au plus ce délai. */
const BACKGROUND_START_FALLBACK_MS = 12_000;
/** Nouvel essai après une lecture de FOND en échec. */
const LOAD_RETRY_DELAYS_MS = [3_000, 10_000, 30_000, 60_000];
/**
 * Nouvel essai pour la partie À L'ÉCRAN : quelqu'un attend devant. Plafonné à
 * 15 s — le serveur reste protégé par le disjoncteur de la partie (une seule
 * sonde réseau toutes les 10 s au pire, voir `bizPartReads`).
 */
const FOCUS_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 15_000];

/** Pages qui affichent les DEUX parties. */
const ALL_PARTS_ROUTES = ['/expenses', '/caisse-generale'];
/** Rapports du seul carburant : ils n'affichent aucune des deux parties. */
const FUEL_REPORT_ROUTES = ['/reports', '/daily-report'];
/**
 * Écrans de RAPPORTS : ils s'ouvrent vides et ne lisent leurs parties qu'au clic
 * sur « Générer » (`useBizReportLoader`). Tant qu'on y est, rien d'autre n'est
 * téléchargé — ni préchargement de fond, ni relecture à chaque vente d'un autre
 * poste : le réseau est réservé à ce que l'utilisateur a demandé.
 */
export function isReportRoute(pathname: string): boolean {
  const p = pathname.replace(/\/+$/, '');
  return FUEL_REPORT_ROUTES.includes(p) || p === '/general-reports' || MODULE_KEYS.some(m => p === `${MODULES[m].base}/reports`);
}
/** Profils du carburant : aucun de leurs écrans permanents ne lit les parties. */
const FUEL_ONLY_ROLES = new Set(['pompiste', 'chef_brigade', 'magasin']);

/**
 * Délai avant l'envoi des lignes PRODUIT dans leur table.
 *
 * Bien plus court que celui du blob : une ligne pèse ~800 octets, pas 665 Ko.
 * Le court délai ne sert qu'à regrouper une rafale (un encaissement qui déduit
 * cinq articles fait UNE écriture au lieu de cinq).
 */
const PRODUCT_PUSH_DEBOUNCE_MS = 500;
/** Nouvelle tentative après un échec d'écriture des produits. */
const PRODUCT_RETRY_MS = 6_000;

/** Verdict d'un enregistrement, rendu à l'appelant de `flush()`. */
export interface SaveOutcome {
  ok: boolean;
  /** Renseigné uniquement quand l'enregistrement a échoué. */
  error?: string;
}

// ─── Actions ────────────────────────────────────────────────────────────────────
/**
 * `at` — horodatage d'écriture IMPOSÉ à la ligne. Il n'existe que pour les
 * collections qui partent aussi dans leur propre table (les produits) : la ligne
 * envoyée en base et la copie gardée dans le blob doivent porter EXACTEMENT le
 * même `_upd`, sinon la fusion les croirait différentes et rejouerait l'une
 * par-dessus l'autre à chaque démarrage. Absent, l'instant courant est pris.
 */
type Action =
  | { type: 'ADD'; module: ModuleKey; coll: BizCollection; item: any; at?: string }
  | { type: 'UPDATE'; module: ModuleKey; coll: BizCollection; item: any; at?: string }
  | { type: 'DELETE'; module: ModuleKey; coll: BizCollection; id: string }
  | { type: 'SET'; module: ModuleKey; coll: BizCollection; items: any[]; at?: string }
  | { type: 'PATCH'; module: ModuleKey; patch: Partial<ModuleState> }
  /** Remplace l'état par une valeur DÉJÀ fusionnée (hydratation, conflit, pull). */
  | { type: 'REPLACE'; state: BizState }
  | { type: 'SET_SESSIONS'; sessions: Record<ModuleKey, BizSession[]> }
  | { type: 'RESET' };

function reducer(state: BizState, action: Action): BizState {
  switch (action.type) {
    /**
     * Toute écriture locale est HORODATÉE : c'est cet horodatage qui permet à la
     * fusion de savoir quelle version d'une ligne est la plus récente, et donc
     * de ne jamais écraser une création par une copie plus ancienne.
     */
    case 'ADD': {
      const mod = state[action.module] as SyncModuleState;
      const item = stampItem(action.item, action.at);
      // Un identifiant recréé ne doit plus être considéré comme supprimé.
      const { [action.item.id]: _removed, ...deletedIds } = mod.deletedIds || {};
      return {
        ...state,
        [action.module]: {
          ...mod,
          deletedIds,
          [action.coll]: [item, ...(mod[action.coll] as any[])],
        },
      };
    }
    case 'UPDATE': {
      const mod = state[action.module];
      const item = stampItem(action.item, action.at);
      return {
        ...state,
        [action.module]: {
          ...mod,
          [action.coll]: (mod[action.coll] as any[]).map(x => (x.id === item.id ? item : x)),
        },
      };
    }
    /**
     * Une suppression laisse une PIERRE TOMBALE : sans elle, la fusion avec la
     * copie du serveur ferait revenir la ligne au prochain démarrage.
     */
    case 'DELETE': {
      const mod = state[action.module] as SyncModuleState;
      return {
        ...state,
        [action.module]: {
          ...mod,
          deletedIds: { ...(mod.deletedIds || {}), [action.id]: nowIso() },
          [action.coll]: (mod[action.coll] as any[]).filter(x => x.id !== action.id),
        },
      };
    }
    case 'SET': {
      const mod = state[action.module];
      const at = action.at || nowIso();
      return { ...state, [action.module]: { ...mod, [action.coll]: action.items.map(x => stampItem(x, at)) } };
    }
    case 'PATCH': {
      const mod = state[action.module] as SyncModuleState;
      const patch: any = { ...action.patch };
      // L'ordre des accès rapides du POS n'est pas une liste d'entités : il se
      // départage sur son propre horodatage.
      if ('posPinned' in patch) patch.posPinnedUpd = nowIso();
      // Idem pour l'option « coût moyen pondéré » de la partie.
      if ('avgCostEnabled' in patch) patch.avgCostEnabledUpd = nowIso();
      // Idem pour les délais de rappel des clients (lavage / vidange).
      if ('rappelConfig' in patch) patch.rappelConfigUpd = nowIso();
      return { ...state, [action.module]: { ...mod, ...patch } };
    }
    case 'REPLACE':
      return action.state;
    /**
     * Les sessions de travail viennent de leur propre table Supabase, jamais du
     * blob JSON : la copie du serveur fait foi, et une session créée localement
     * qui n'a pas encore atteint la table (hors ligne) est conservée derrière
     * elle pour que rien ne soit perdu.
     */
    case 'SET_SESSIONS': {
      const next = { ...state } as BizState;
      let changed = false;
      (['cafeteria', 'lavage'] as ModuleKey[]).forEach(key => {
        const remote = action.sessions[key] || [];
        const known = new Set(remote.map(s => s.id));
        const localOnly = (state[key]?.sessions || []).filter(s => !known.has(s.id));
        const merged = [...remote, ...localOnly]
          .sort((a, b) => new Date(b.openedAt).getTime() - new Date(a.openedAt).getTime());
        if (sessionsSignature(merged) === sessionsSignature(state[key]?.sessions || [])) return;
        changed = true;
        next[key] = { ...state[key], sessions: merged };
      });
      // Rien de neuf : rendre le MÊME état évite un ré-enregistrement inutile à
      // chaque retour sur l'onglet.
      return changed ? next : state;
    }
    case 'RESET':
      return emptyBizState();
    default:
      return state;
  }
}

/** Empreinte d'une liste de sessions — sert à repérer un rafraîchissement à vide. */
function sessionsSignature(list: BizSession[]): string {
  return list.map(s => `${s.id}|${s.status}|${s.closedAt || ''}|${s.closingCash ?? ''}`).join(';');
}

function isValidState(v: any): v is BizState {
  return !!v && !!v.cafeteria && !!v.lavage;
}

/** Collections merged from a removed part into a surviving one. */
const MERGED_COLLECTIONS: BizCollection[] = [
  'categories', 'marques', 'roles', 'products', 'purchases', 'sales',
  'clients', 'suppliers', 'workers', 'expenses', 'caisse', 'reparations',
  'productions', 'fiches', 'comptoir', 'destructions', 'sessions', 'payRequests',
  'inventaires', 'messageTemplates', 'rappels',
];

/** Plie les parties retirées dans celles qui leur survivent (copies très anciennes). */
function foldRemovedParts(raw: any): any {
  const state: any = { ...raw };
  const fold = (from: string, into: ModuleKey) => {
    const src = state[from];
    if (!src) return;
    const dst = { ...(state[into] || EMPTY_MODULE()) };
    for (const coll of MERGED_COLLECTIONS) {
      const a = Array.isArray(dst[coll]) ? dst[coll] : [];
      const b = Array.isArray(src[coll]) ? src[coll] : [];
      const seen = new Set(a.map((x: any) => x?.id));
      dst[coll] = [...a, ...b.filter((x: any) => x?.id && !seen.has(x.id))];
    }
    state[into] = dst;
    delete state[from];
  };
  // the Restaurant part was removed → its data folds into Cafétéria;
  // the Magasin part was removed   → its data folds into Lavage (which now
  // hosts the point-de-vente and ventes screens).
  fold('restaurant', 'cafeteria');
  fold('magasin', 'lavage');
  return state;
}

/**
 * Brings ONE part, as saved by an older build, up to the current shape:
 *  • the Services catalogue was removed     → each intervention keeps the sum of
 *    its services as the hand-typed `serviceTotal`
 *  • appointments were removed              → kept as pending interventions
 *  • the new `sessions` / `payRequests` collections are created empty
 *
 * Each part is read — and therefore migrated — on its own: the Cafétéria
 * screen never pays for the Lavage. A missing part (`null`) is an empty one.
 */
export function migrateModule(key: ModuleKey, raw: unknown): ModuleState {
  const mod: any = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? { ...(raw as object) }
    : EMPTY_MODULE();
  // Guarantee every collection of the current ModuleState exists.
  const base: any = EMPTY_MODULE();
  for (const k of Object.keys(base)) if (!Array.isArray(mod[k])) mod[k] = base[k];
  // Méta-données de fusion (ajoutées par une version plus récente).
  if (!mod.deletedIds || typeof mod.deletedIds !== 'object') mod.deletedIds = {};
  // Reste du jeu de démonstration retiré : il ne doit plus rien peupler —
  // sans pour autant couper les liens des lignes de la station.
  purgeSeedRows(mod);
  // Filet pour les copies déjà abîmées par la première version du nettoyage :
  // un produit sans catégorie vivante retrouve la sienne par son nom.
  relinkOrphanRefs(mod);

  mod.reparations = (mod.reparations as any[]).map(r => {
    const legacyServices: { price?: number }[] = Array.isArray(r.services) ? r.services : [];
    const serviceTotal = typeof r.serviceTotal === 'number'
      ? r.serviceTotal
      : legacyServices.reduce((s, x) => s + (Number(x.price) || 0), 0);
    const { services, comingDate, ...rest } = r;
    const kind = r.kind === 'appointment' ? 'reparation' : r.kind;
    // One prestation per intervention before the multi-prestation form existed:
    // rebuilding it here means every screen can read `prestations` blindly.
    const prestations = Array.isArray(r.prestations) && r.prestations.length
      ? r.prestations
      : (serviceTotal > 0
        ? [{
          id: `${r.id}-p1`,
          kind: kind === 'mixte' ? 'reparation' : kind,
          label: r.problem || (kind === 'lavage' ? 'Lavage' : 'Vidange'),
          amount: serviceTotal,
          workerIds: Array.isArray(r.workers) ? r.workers : [],
        }]
        : []);
    const productsTotal = (Array.isArray(r.usedProducts) ? r.usedProducts : [])
      .reduce((s: number, x: any) => s + (Number(x.total) || (Number(x.qty) || 0) * (Number(x.unitPrice) || 0)), 0);
    return {
      ...rest,
      serviceTotal,
      prestations,
      // No remise existed before: the subtotal is simply the old total.
      subtotal: typeof r.subtotal === 'number' ? r.subtotal : serviceTotal + productsTotal,
      discountType: r.discountType,
      discountValue: r.discountValue,
      discountAmount: typeof r.discountAmount === 'number' ? r.discountAmount : 0,
      kind,
      status: r.kind === 'appointment' ? 'pending' : r.status,
    };
  });

  // Lavage employees created before the speciality existed are polyvalent, so
  // they keep showing up on both kinds of prestation.
  mod.workers = (mod.workers as any[]).map(w => ({
    ...w,
    workerKind: w.workerKind || (key === 'lavage' ? 'both' : undefined),
  }));
  delete mod.services;
  return mod as ModuleState;
}

/** Une copie COMPLÈTE (ancien cache du navigateur), ramenée à la forme actuelle. */
function migrate(raw: any): BizState | null {
  if (!raw || typeof raw !== 'object') return null;
  const state = foldRemovedParts(raw);
  const out = {
    cafeteria: migrateModule('cafeteria', state.cafeteria),
    lavage: migrateModule('lavage', state.lavage),
  };
  return isValidState(out) ? out : null;
}

// ─── Copie locale : le journal des modifications en attente ─────────────────────
/** Ce que le serveur sait faire pour le moteur de synchronisation. */
const SERVER: BizServer = {
  peekRev: () => peekBizStoreRevStatus(),
  readModules: modules => loadBizStoreModules(modules),
  saveDelta: (delta, baseRev) => saveBizStoreDelta(delta, baseRev),
  saveFull: (state, baseRev) => saveBizStore(state, baseRev),
};

/** Horodatage d'écriture le plus récent d'une copie — dit son âge réel. */
function newestStamp(state: BizState): number {
  const ceiling = Date.now() + 86_400_000;   // une horloge en avance ne compte pas
  let newest = 0;
  const see = (v: unknown) => {
    const t = typeof v === 'string' ? Date.parse(v) : NaN;
    if (Number.isFinite(t) && t > newest && t <= ceiling) newest = t;
  };
  for (const m of MODULE_KEYS) {
    const mod: any = state[m];
    for (const coll of MERGE_COLLECTIONS) {
      const rows = Array.isArray(mod?.[coll]) ? mod[coll] : [];
      for (const row of rows) see(row?.[STAMP]);
    }
    for (const at of Object.values(mod?.deletedIds || {})) see(at);
  }
  return newest;
}

/** Lue une seule fois par chargement de l'application (puis effacée du navigateur). */
let legacyCopy: BizState | null | undefined;
function takeLegacyCopy(): BizState | null {
  if (legacyCopy !== undefined) return legacyCopy;
  legacyCopy = null;
  let raw: string | null = null;
  try { raw = localStorage.getItem(LEGACY_STORAGE_KEY); } catch { return null; }
  if (raw === null) return null;
  try { localStorage.removeItem(LEGACY_STORAGE_KEY); } catch { /* ignore */ }
  try {
    const state = migrate(JSON.parse(raw));
    if (state && Date.now() - newestStamp(state) <= LOCAL_COPY_MAX_AGE_MS) legacyCopy = state;
  } catch { /* copie illisible : ignorée */ }
  return legacyCopy;
}

function readJournal(m: ModuleKey): Partial<SyncModuleState> | null {
  try {
    const raw = localStorage.getItem(JOURNAL_PREFIX + m);
    if (!raw) return null;
    const entry = JSON.parse(raw);
    if (!entry || entry.v !== 1 || !entry.module || typeof entry.module !== 'object') return null;
    const at = Date.parse(entry.at);
    if (!Number.isFinite(at) || Date.now() - at > LOCAL_COPY_MAX_AGE_MS) return null;
    return entry.module as Partial<SyncModuleState>;
  } catch {
    return null;
  }
}

function writeJournal(m: ModuleKey, partial: Partial<SyncModuleState>): boolean {
  try {
    localStorage.setItem(JOURNAL_PREFIX + m, JSON.stringify({ v: 1, at: nowIso(), module: partial }));
    return true;
  } catch {
    return false;   // quota : l'envoi au serveur reste la vraie sauvegarde
  }
}

function clearJournal(m: ModuleKey): void {
  try { localStorage.removeItem(JOURNAL_PREFIX + m); } catch { /* ignore */ }
}

interface Boot {
  state: BizState;
  /** Parties dont la copie locale porte peut-être du travail jamais envoyé. */
  restored: ModuleKey[];
  /** Parties qui ont une entrée de journal dans le navigateur. */
  journaled: ModuleKey[];
}

/**
 * État de départ : vide — ce qui s'affiche vient du serveur — sauf ce que le
 * journal (ou l'ancienne copie, une dernière fois) garde de modifications qui
 * n'avaient pas pu partir. Ces parties partent « à envoyer » : dès qu'elles
 * sont lues, la fusion décide de ce qui manque encore au serveur.
 */
function bootLocalState(): Boot {
  let state = emptyBizState();
  const restored = new Set<ModuleKey>();
  const journaled: ModuleKey[] = [];
  const legacy = takeLegacyCopy();
  if (legacy) {
    state = legacy;
    MODULE_KEYS.forEach(m => restored.add(m));
  }
  for (const m of MODULE_KEYS) {
    const partial = readJournal(m);
    if (!partial) continue;
    journaled.push(m);
    restored.add(m);
    state = {
      ...state,
      [m]: mergeModuleState(state[m] as SyncModuleState, partial as SyncModuleState) as ModuleState,
    };
  }
  return { state, restored: [...restored], journaled };
}

function asModuleKey(v: unknown): ModuleKey | null {
  return MODULE_KEYS.includes(v as ModuleKey) ? (v as ModuleKey) : null;
}

/** Parties qu'affiche la page `pathname`. */
export function focusModulesFor(pathname: string): ModuleKey[] {
  if (isReportRoute(pathname)) return [];
  const p = pathname.replace(/\/+$/, '') || '/';
  const under = (base: string) => p === base || p.startsWith(`${base}/`);
  for (const m of MODULE_KEYS) if (under(MODULES[m].base)) return [m];
  if (ALL_PARTS_ROUTES.some(under)) return [...MODULE_KEYS];
  return [];
}

function revOf(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

/** Un message lisible pour l'écran — le détail technique reste dans la console. */
export function readableBizError(raw: string | null | undefined): string {
  const msg = (raw || '').trim();
  if (!msg) return 'Erreur inconnue';
  if (/cooling down/i.test(msg)) return 'Serveur momentanément saturé — nouvel essai automatique dans un instant';
  if (/Backend unavailable/i.test(msg)) return `Serveur indisponible (${msg.match(/HTTP \d+/)?.[0] ?? 'erreur'}) — nouvel essai automatique`;
  if (/timed? ?out|timeout|aborted/i.test(msg)) return 'Le serveur met trop de temps à répondre — nouvel essai automatique';
  if (/Failed to fetch|NetworkError|Load failed|network/i.test(msg)) return 'Connexion au serveur impossible — vérifiez le réseau';
  return msg;
}

// ─── Context ─────────────────────────────────────────────────────────────────────
/** Ce que l'application peut savoir de l'état de la synchronisation. */
export interface BizSyncState {
  /** Un enregistrement est en cours. */
  saving: boolean;
  /** Des modifications locales ne sont pas encore confirmées par le serveur. */
  pending: boolean;
  /** Dernier échec d'enregistrement (null quand tout va bien). */
  error: string | null;
  /** Dernière confirmation reçue du serveur. */
  lastSavedAt: string | null;
}

/**
 * État d'écriture du CATALOGUE, qui ne passe plus par le blob mais par sa propre
 * table (`biz_products`). C'est lui qui dit si un produit est réellement en
 * base — donc si son brouillon peut être effacé.
 */
export interface BizProductsSync {
  /** Une écriture de produit est en cours. */
  saving: boolean;
  /** Produits dont l'écriture n'est pas encore confirmée par la base. */
  pending: ReadonlySet<string>;
  /** Dernier échec d'écriture (null quand tout va bien). */
  error: string | null;
  /**
   * `false` quand la table n'existe pas encore (migration non passée) : tout
   * repasse alors par le blob, exactement comme avant.
   */
  relational: boolean;
}

const NO_PENDING: ReadonlySet<string> = new Set();

/** Où en est la lecture d'une partie. */
export interface BizModuleStatus {
  /** Lue au moins une fois : ce qui s'affiche est ce que porte le serveur. */
  loaded: boolean;
  /** Une lecture est en cours. */
  loading: boolean;
  /** Dernière lecture en échec (null quand tout va bien). */
  error: string | null;
}

interface BizContextValue {
  state: BizState;
  dispatch: (action: Action) => void;
  /** Enregistre tout de suite et rend le verdict du serveur. */
  flush: () => Promise<SaveOutcome>;
  /** Attend qu'une écriture ait bien été prise en compte. */
  waitFor: (predicate: (s: BizState) => boolean, timeoutMs?: number) => Promise<boolean>;
  sync: BizSyncState;
  /** Écrit une fiche produit DANS SA TABLE et attend le verdict de la base. */
  confirmProduct: (module: ModuleKey, product: BizProduct, mode: 'add' | 'update') => Promise<SaveOutcome>;
  productsSync: BizProductsSync;
  /** Lecture de chaque partie. */
  modules: Record<ModuleKey, BizModuleStatus>;
  /** Parties qu'affiche la page courante (et que ce poste gère). */
  focus: ModuleKey[];
  /** Relance tout de suite la lecture d'une partie (bouton « Réessayer »). */
  reload: (module: ModuleKey) => void;
  /** Lit, à la demande, les parties d'un rapport (rien si elles sont à jour). */
  loadForReport: (modules: readonly ModuleKey[]) => Promise<{ ready: boolean; error: string | null }>;
}
const Ctx = createContext<BizContextValue | null>(null);

function statusOf(
  engine: BizSyncEngine,
  loading: ReadonlySet<ModuleKey>,
  errors: Partial<Record<ModuleKey, string>>,
): Record<ModuleKey, BizModuleStatus> {
  const out = {} as Record<ModuleKey, BizModuleStatus>;
  for (const m of MODULE_KEYS) {
    out[m] = { loaded: engine.isLoaded(m), loading: loading.has(m), error: errors[m] ?? null };
  }
  return out;
}

const sameStatus = (a: BizModuleStatus, b: BizModuleStatus) =>
  a.loaded === b.loaded && a.loading === b.loading && a.error === b.error;

export function BizProvider({ children, userRole }: { children: React.ReactNode; userRole?: string }) {
  // ── Qui gère quoi, et qu'affiche la page ────────────────────────────────────
  const { currentModuleWorker, isLoading: appLoading, isSyncing: appSyncing } = useAppState();
  const { pathname } = useLocation();
  const isModuleWorker = userRole === 'module_worker';
  const workerModule = isModuleWorker ? asModuleKey(currentModuleWorker?.moduleKey) : null;
  /**
   * Un employé d'une partie ne gère QUE la sienne — et rien tant qu'on ne sait
   * pas laquelle (ses écrans attendent aussi). Les autres profils gèrent tout.
   */
  const managedKey = isModuleWorker ? (workerModule ?? '') : MODULE_KEYS.join(',');
  const managed = useMemo(
    () => (managedKey ? managedKey.split(',') as ModuleKey[] : []),
    [managedKey],
  );
  const focusKey = focusModulesFor(pathname).filter(m => managed.includes(m)).join(',');
  const focus = useMemo(() => (focusKey ? focusKey.split(',') as ModuleKey[] : []), [focusKey]);
  /** Écran de rapports : rien ne se lit tout seul (voir `isReportRoute`). */
  const onReport = isReportRoute(pathname);
  /** Profils dont un écran permanent (alertes, pastilles du menu) lit les parties. */
  const preload = !isModuleWorker && !FUEL_ONLY_ROLES.has(userRole ?? '');

  // ── L'état local : la RÉFÉRENCE fait foi ─────────────────────────────────────
  /**
   * `stateRef` est mis à jour au moment même de chaque écriture — pas après le
   * rendu. Une fusion avec le serveur part donc toujours du dernier état, même
   * si React n'a pas encore redessiné : aucune saisie ne peut se glisser entre
   * les deux et être perdue.
   */
  const bootRef = useRef<Boot | null>(null);
  if (!bootRef.current) bootRef.current = bootLocalState();
  const [state, setState] = useState<BizState>(bootRef.current.state);
  const stateRef = useRef<BizState>(bootRef.current.state);
  const commit = useCallback((next: BizState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const engineRef = useRef<BizSyncEngine | null>(null);
  if (!engineRef.current) {
    const boot = bootRef.current;
    // Ce que le journal a restauré n'est PAS confirmé : il repartira s'il
    // manque au serveur.
    const confirmedAtStart = { ...boot.state } as BizState;
    for (const m of boot.restored) confirmedAtStart[m] = EMPTY_MODULE();
    const host: BizEngineHost = {
      getLocal: () => stateRef.current,
      setLocal: next => commit(next),
      migrateModule,
    };
    engineRef.current = new BizSyncEngine(SERVER, host, confirmedAtStart);
    engineRef.current.setManaged(managed);
  }
  const engine = engineRef.current;
  const mounted = useRef(true);

  const [sync, setSync] = useState<BizSyncState>({
    saving: false, pending: false, error: null, lastSavedAt: null,
  });
  /** Même chose, lisible sans re-créer les fonctions à chaque changement. */
  const syncRef = useRef(sync);
  const applySync = useCallback((patch: Partial<BizSyncState>) => {
    syncRef.current = { ...syncRef.current, ...patch };
    setSync(syncRef.current);
  }, []);

  // ── Lecture de chaque partie ─────────────────────────────────────────────────
  const loadingSet = useRef(new Set<ModuleKey>());
  const loadErrors = useRef<Partial<Record<ModuleKey, string>>>({});
  const [modules, setModules] = useState(() => statusOf(engine, loadingSet.current, loadErrors.current));
  const refreshStatus = useCallback(() => {
    if (!mounted.current) return;
    setModules(prev => {
      const next = statusOf(engine, loadingSet.current, loadErrors.current);
      return MODULE_KEYS.every(m => sameStatus(prev[m], next[m])) ? prev : next;
    });
  }, [engine]);

  // ── Journal local ────────────────────────────────────────────────────────────
  const journaled = useRef(new Set<ModuleKey>(bootRef.current.journaled));
  /** État de chaque partie au moment de sa dernière écriture dans le journal. */
  const journalOf = useRef<Partial<Record<ModuleKey, ModuleState>>>({});
  /** Garde dans le navigateur ce qui n'a pas pu partir (hors ligne, fermeture). */
  const writeJournals = useCallback(() => {
    const local = stateRef.current;
    for (const m of engine.dirtyModules()) {
      if (journalOf.current[m] === local[m]) continue;   // déjà écrit pour cet état
      let partial: Partial<SyncModuleState> | null = null;
      try { partial = engine.pendingPartial(m); } catch { partial = null; }
      if (!partial) continue;
      if (writeJournal(m, partial)) {
        journaled.current.add(m);
        journalOf.current[m] = local[m];
      }
    }
  }, [engine]);
  /** Une partie lue et sans rien en attente n'a plus besoin de journal. */
  const clearCleanJournals = useCallback(() => {
    if (!journaled.current.size) return;
    const dirty = new Set(engine.dirtyModules());
    for (const m of [...journaled.current]) {
      if (!engine.isManaged(m) || !engine.isLoaded(m) || dirty.has(m)) continue;
      clearJournal(m);
      journaled.current.delete(m);
      delete journalOf.current[m];
    }
  }, [engine]);

  // ── Enregistrement ───────────────────────────────────────────────────────────
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savingCount = useRef(0);
  /** Envoi différé — reprogrammé tant que la saisie continue. */
  const runSaveRef = useRef<() => Promise<SaveOutcome>>(async () => ({ ok: true }));
  const scheduleSave = useCallback((delay = SAVE_DEBOUNCE_MS) => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => { saveTimer.current = null; void runSaveRef.current(); }, delay);
  }, []);

  /**
   * Envoie ce qui a changé et rend le verdict du serveur. Les appels
   * concurrents passent l'un après l'autre (le moteur les met en file) : le
   * second ne renvoie que ce que le premier n'emportait pas.
   */
  const flush = useCallback(async (): Promise<SaveOutcome> => {
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
    if (!engine.hasPending()) {
      if (savingCount.current === 0 && (syncRef.current.pending || syncRef.current.error)) {
        applySync({ pending: false, error: null });
      }
      clearCleanJournals();
      return { ok: true };
    }

    savingCount.current += 1;
    if (!syncRef.current.saving) applySync({ saving: true });
    let outcome: SaveOutcome;
    try {
      const res = await engine.save();
      outcome = res.ok ? { ok: true } : { ok: false, error: readableBizError(res.error) };
      if (!res.ok) console.warn('[biz] enregistrement :', res.error);
    } catch (e) {
      console.warn('[biz] enregistrement :', e);
      outcome = { ok: false, error: readableBizError(errorMessage(e)) };
    } finally {
      savingCount.current -= 1;
    }

    const pending = engine.hasPending();
    applySync({
      saving: savingCount.current > 0,
      pending,
      error: outcome.ok ? null : (outcome.error || 'Enregistrement impossible'),
      ...(outcome.ok ? { lastSavedAt: nowIso() } : {}),
    });
    if (outcome.ok) clearCleanJournals(); else writeJournals();
    // De nouvelles modifications sont arrivées pendant l'envoi, ou l'envoi a
    // échoué : on repasse plus tard, l'utilisateur n'a rien à faire.
    if (pending) scheduleSave(outcome.ok ? SAVE_DEBOUNCE_MS : SAVE_RETRY_MS);
    // Un enregistrement peut avoir lu une partie (travail restauré du journal).
    refreshStatus();
    return outcome;
  }, [engine, applySync, clearCleanJournals, writeJournals, scheduleSave, refreshStatus]);

  useEffect(() => { runSaveRef.current = flush; }, [flush]);

  /** Applique une action à l'état local et programme son envoi. */
  const apply = useCallback((action: Action) => {
    const prev = stateRef.current;
    const next = reducer(prev, action);
    if (next === prev) return;
    commit(next);
    // Les sessions viennent de LEUR table : les recevoir ne crée rien à envoyer.
    if (action.type === 'SET_SESSIONS') engine.adoptIfClean(prev, next);
    if (!engine.hasPending()) return;
    if (!syncRef.current.pending) applySync({ pending: true });
    if (action.type !== 'SET_SESSIONS' || !saveTimer.current) scheduleSave();
  }, [engine, commit, applySync, scheduleSave]);

  /**
   * Attend qu'une écriture soit visible dans l'état avant d'enregistrer. Depuis
   * que `stateRef` est mis à jour à l'écriture même, c'est immédiat ; l'attente
   * reste un filet pour les appelants qui écrivent par un autre chemin.
   */
  const waitFor = useCallback((predicate: (s: BizState) => boolean, timeoutMs = 3_000) => (
    new Promise<boolean>(resolve => {
      const started = Date.now();
      const tick = () => {
        if (predicate(stateRef.current)) return resolve(true);
        if (Date.now() - started >= timeoutMs) return resolve(false);
        setTimeout(tick, 25);
      };
      tick();
    })
  ), []);

  // ── LE CATALOGUE : une ligne par produit, écrite dans sa propre table ──────
  /**
   * POURQUOI LES PRODUITS SORTENT DU BLOB
   * Le blob pèse 665 Ko (dont 567 Ko de ventes) et part EN ENTIER à chaque
   * modification. Créer un produit de 800 octets envoyait donc 665 Ko : au-delà
   * de huit secondes la requête était abandonnée et l'écran annonçait « Le
   * serveur refuse les enregistrements » alors que la base allait très bien.
   *
   * Une fiche produit part maintenant seule, dans `biz_products`. Le blob garde
   * sa copie (sauvegarde, restauration, postes non migrés), mais il ne décide
   * plus de rien : c'est la ligne qui fait foi, et c'est son verdict qui efface
   * — ou non — le brouillon.
   */
  const productQueue = useRef(new Map<string, { module: ModuleKey; product: BizProduct | null }>());
  const productTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const productFlight = useRef<Promise<SaveOutcome> | null>(null);
  const runProductPushRef = useRef<() => Promise<SaveOutcome>>(async () => ({ ok: true }));

  const [productsSync, setProductsSync] = useState<BizProductsSync>({
    saving: false, pending: NO_PENDING, error: null, relational: true,
  });
  const productsSyncRef = useRef(productsSync);
  const applyProductsSync = useCallback((patch: Partial<BizProductsSync>) => {
    productsSyncRef.current = { ...productsSyncRef.current, ...patch };
    setProductsSync(productsSyncRef.current);
  }, []);

  /** Publie la liste des fiches encore en attente — c'est elle que lisent les brouillons. */
  const publishPending = useCallback(() => {
    const ids = new Set(productQueue.current.keys());
    const prev = productsSyncRef.current.pending;
    if (prev.size === ids.size && [...ids].every(id => prev.has(id))) return;
    applyProductsSync({ pending: ids });
  }, [applyProductsSync]);

  const scheduleProductPush = useCallback((delay = PRODUCT_PUSH_DEBOUNCE_MS) => {
    if (productTimer.current) clearTimeout(productTimer.current);
    productTimer.current = setTimeout(() => {
      productTimer.current = null;
      void runProductPushRef.current();
    }, delay);
  }, []);

  /** Met une fiche (ou sa suppression, `product` à `null`) dans la file d'envoi. */
  const queueProduct = useCallback((module: ModuleKey, id: string, product: BizProduct | null) => {
    if (!productsSyncRef.current.relational || !id) return;
    productQueue.current.set(id, { module, product });
    publishPending();
    scheduleProductPush();
  }, [publishPending, scheduleProductPush]);

  /** Vide la file vers la base. Rend le verdict — c'est lui qui compte. */
  const pushProductsNow = useCallback(async (): Promise<SaveOutcome> => {
    const batch = [...productQueue.current.entries()];
    if (!batch.length) return { ok: true };

    const upserts: ProductRowInput[] = [];
    const deletes: string[] = [];
    for (const [id, entry] of batch) {
      if (entry.product) upserts.push({ module: entry.module, product: entry.product });
      else deletes.push(id);
    }

    applyProductsSync({ saving: true });
    // Les deux passent toujours : une suppression n'a pas à attendre qu'une
    // création se règle, et inversement.
    const written = await saveBizProducts(upserts);
    const removed = await deleteBizProducts(deletes);

    // Migration non passée : le blob reprend seul le travail, comme avant. Rien
    // n'est perdu — il porte la même copie des produits.
    if (written.missingTable || removed.missingTable) {
      productQueue.current.clear();
      applyProductsSync({ saving: false, relational: false, pending: NO_PENDING, error: null });
      return { ok: true };
    }

    // Ce qui est passé quitte la file ; ce qui a été refusé y reste et sera
    // réessayé. Une fiche RÉÉCRITE pendant l'envoi porte une autre entrée : elle
    // reste elle aussi, sinon la dernière saisie serait tenue pour enregistrée.
    const failed = new Set([...(written.failedIds || []), ...(removed.failedIds || [])]);
    for (const [id, entry] of batch) {
      if (failed.has(id)) continue;
      if (productQueue.current.get(id) === entry) productQueue.current.delete(id);
    }
    publishPending();

    if (!failed.size) {
      applyProductsSync({ saving: false, error: null });
      return { ok: true };
    }

    const error = written.error || removed.error || 'Enregistrement du produit impossible';
    applyProductsSync({ saving: false, error });
    scheduleProductPush(PRODUCT_RETRY_MS);
    return { ok: false, error };
  }, [applyProductsSync, publishPending, scheduleProductPush]);

  /** Un seul envoi de produits à la fois ; les appels concurrents attendent le même. */
  const flushProducts = useCallback(async (): Promise<SaveOutcome> => {
    if (productTimer.current) { clearTimeout(productTimer.current); productTimer.current = null; }
    if (productFlight.current) await productFlight.current.catch(() => undefined);
    if (!productQueue.current.size) {
      const err = productsSyncRef.current.error;
      return err ? { ok: false, error: err } : { ok: true };
    }
    const run = pushProductsNow();
    productFlight.current = run;
    try { return await run; } finally { productFlight.current = null; }
  }, [pushProductsNow]);

  useEffect(() => { runProductPushRef.current = flushProducts; }, [flushProducts]);

  /**
   * Applique le catalogue de la base par-dessus l'état courant — aux seules
   * parties lues (une partie pas encore lue le recevra avec sa lecture). Une
   * partie qui n'attendait rien reste PROPRE : sans cela, la moindre
   * modification de produit faite sur un autre poste déclencherait ici un
   * réenregistrement du blob.
   */
  const applyRemoteCatalogue = useCallback((remote: Record<ModuleKey, BizProduct[]>) => {
    const scoped = {} as Record<ModuleKey, BizProduct[]>;
    for (const m of MODULE_KEYS) {
      scoped[m] = engine.isManaged(m) && engine.isLoaded(m) ? (remote[m] || []) : [];
    }
    const prev = stateRef.current;
    const next = mergeRemoteProducts(prev, scoped);
    if (next === prev) return;
    commit(next);
    engine.adoptIfClean(prev, next);
  }, [engine, commit]);

  /**
   * RATTRAPAGE : les fiches de cette partie que la base n'a pas (créées pendant
   * une panne réseau, ou juste avant la fermeture du navigateur) repartent
   * d'elles-mêmes, sans que personne ait à cliquer.
   */
  const queueMissingProducts = useCallback((m: ModuleKey, remote: Record<ModuleKey, BizProduct[]>) => {
    for (const row of productsMissingFromRemote(stateRef.current, remote)) {
      if (row.module === m) queueProduct(row.module, row.product.id, row.product);
    }
  }, [queueProduct]);

  /**
   * Toute écriture de l'application passe par ici. Un produit part EN PLUS dans
   * sa table, avec EXACTEMENT l'horodatage que porte la copie du blob (`at`) —
   * deux horodatages différents feraient croire à la fusion que les deux copies
   * divergent, et l'une réécrirait l'autre à chaque démarrage.
   */
  const dispatchSync = useCallback((action: Action) => {
    if ((action.type === 'ADD' || action.type === 'UPDATE') && action.coll === 'products' && action.item?.id) {
      // L'appelant peut imposer l'horodatage : c'est à lui qu'il reconnaîtra,
      // dans l'état rendu, SA version de la fiche (voir `confirmProduct`).
      const at = action.at || nowIso();
      const item = stampItem(action.item, at) as BizProduct;
      queueProduct(action.module, item.id, item);
      apply({ ...action, item, at });
      return;
    }
    if (action.type === 'DELETE' && action.coll === 'products') {
      queueProduct(action.module, action.id, null);
    }
    if (action.type === 'SET' && action.coll === 'products') {
      const at = nowIso();
      const items = action.items.map(x => stampItem(x, at)) as BizProduct[];
      const kept = new Set(items.map(p => p?.id));
      for (const gone of ((stateRef.current[action.module]?.products || []) as BizProduct[])) {
        if (!kept.has(gone.id)) queueProduct(action.module, gone.id, null);
      }
      for (const p of items) if (p?.id) queueProduct(action.module, p.id, p);
      apply({ ...action, items, at });
      return;
    }
    apply(action);
  }, [queueProduct, apply]);

  /**
   * Écrit une fiche produit et NE REND LA MAIN QU'AVEC LE VERDICT DE LA BASE.
   * L'appelant (création, modification, renvoi d'un brouillon) sait donc, à coup
   * sûr, si la ligne existe côté serveur — et garde le brouillon sinon.
   */
  const confirmProduct = useCallback(async (
    module: ModuleKey, product: BizProduct, mode: 'add' | 'update',
  ): Promise<SaveOutcome> => {
    const at = nowIso();
    dispatchSync({ type: mode === 'add' ? 'ADD' : 'UPDATE', module, coll: 'products', item: product, at });
    // La fiche doit être passée par le rendu avant qu'on annonce quoi que ce
    // soit — et c'est CETTE version qu'on attend (son horodatage), pas la simple
    // présence de l'id : en modification, l'ancienne version est déjà là, et
    // l'envoi du blob serait parti sans la nouvelle.
    await waitFor(s => ((s[module].products || []) as BizProduct[])
      .some(p => p?.id === product.id && (p as any)?.[STAMP] === at));

    // Table absente (migration non passée) : le blob décide, comme avant.
    if (!productsSyncRef.current.relational) return flush();

    await flushProducts();
    // La table s'est révélée absente pendant l'envoi : le blob reprend la main,
    // et c'est LUI qui doit alors confirmer — sinon on annoncerait un
    // enregistrement que personne n'a fait.
    if (!productsSyncRef.current.relational) return flush();

    // La copie du blob suit, sans que l'utilisateur ait à l'attendre.
    scheduleSave();

    // Le verdict porte sur CETTE fiche : elle a quitté la file, donc la base
    // l'a acceptée. L'échec d'une autre ligne ne doit pas retenir son brouillon.
    if (!productQueue.current.has(product.id)) return { ok: true };
    return { ok: false, error: productsSyncRef.current.error || 'Enregistrement du produit impossible' };
  }, [dispatchSync, waitFor, flush, flushProducts, scheduleSave]);

  // ── Sessions de travail (leur propre table) ─────────────────────────────────
  // Last snapshot read from `biz_sessions`, re-applied after any blob read so
  // the shared JSON never resurrects a stale session of another employee.
  const sessionsRef = useRef<Record<ModuleKey, BizSession[]> | null>(null);
  /** Lues dès la première lecture d'une partie — pas avant : un pompiste n'en a pas l'usage. */
  const sessionsStarted = useRef(false);

  /** Re-reads the sessions table (one row per session, per employee). */
  const syncSessions = useCallback(async () => {
    sessionsStarted.current = true;
    const remote = await loadBizSessions();
    if (!remote || !mounted.current) return;   // table absente (migration non passée) — le blob suffit
    sessionsRef.current = remote;
    apply({ type: 'SET_SESSIONS', sessions: remote });
  }, [apply]);

  // ── Chargement : la partie à l'écran d'abord ─────────────────────────────────
  /** Parties à lire tout de suite : celles de la page (ou la partie de l'employé). */
  const priorityRef = useRef<ModuleKey[]>([]);
  /** Parties lues en arrière-plan, une à la fois, une fois le carburant chargé. */
  const backgroundRef = useRef<ModuleKey[]>([]);
  const bgAllowed = useRef(false);
  /** Une relecture paresseuse des parties de fond est due. */
  const bgDue = useRef(false);
  const bgTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pumpTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pumpAt = useRef(0);
  const pumpRef = useRef<() => void>(() => undefined);
  const lastRead = useRef<Partial<Record<ModuleKey, { at: number; ms: number }>>>({});
  const failures = useRef<Partial<Record<ModuleKey, number>>>({});
  const retryAt = useRef<Partial<Record<ModuleKey, number>>>({});

  /** Relance la file de lecture dans `delay` ms — le plus tôt demandé l'emporte. */
  const schedulePump = useCallback((delay: number) => {
    const wait = Math.max(0, delay);
    const at = Date.now() + wait;
    if (pumpTimer.current && pumpAt.current <= at) return;
    if (pumpTimer.current) clearTimeout(pumpTimer.current);
    pumpAt.current = at;
    pumpTimer.current = setTimeout(() => { pumpTimer.current = null; pumpRef.current(); }, wait);
  }, []);

  /** Temps à attendre avant de relire cette partie (échec récent, ou relecture trop proche). */
  const holdOff = useCallback((m: ModuleKey): number => {
    const now = Date.now();
    let wait = (retryAt.current[m] ?? 0) - now;
    const last = lastRead.current[m];
    if (last && engine.isLoaded(m)) {
      const gap = Math.min(MAX_REFRESH_GAP_MS, Math.max(FOCUS_REFRESH_DELAY_MS, last.ms * 2));
      wait = Math.max(wait, last.at + gap - now);
    }
    return wait;
  }, [engine]);

  /** Lit UNE partie, avec — à sa première lecture — le catalogue de ses produits. */
  const runLoad = useCallback(async (m: ModuleKey) => {
    loadingSet.current.add(m);
    refreshStatus();
    const first = !engine.isLoaded(m);
    const started = Date.now();
    if (!sessionsStarted.current) void syncSessions();
    const [res, catalogue] = await Promise.all([
      engine.refresh([m]),
      first && productsSyncRef.current.relational ? loadBizProducts() : Promise.resolve(null),
    ]);
    loadingSet.current.delete(m);
    lastRead.current[m] = { at: Date.now(), ms: Date.now() - started };
    if (!mounted.current) return;

    if (!res.ok) {
      const n = failures.current[m] ?? 0;
      failures.current[m] = n + 1;
      const delays = priorityRef.current.includes(m) ? FOCUS_RETRY_DELAYS_MS : LOAD_RETRY_DELAYS_MS;
      const delay = delays[Math.min(n, delays.length - 1)];
      retryAt.current[m] = Date.now() + delay;
      loadErrors.current[m] = readableBizError(res.error);
      console.warn(`[biz] lecture « ${m} » :`, res.error);
      refreshStatus();
      schedulePump(delay);
      return;
    }
    delete failures.current[m];
    delete retryAt.current[m];
    delete loadErrors.current[m];

    // Le catalogue de la base s'applique PAR-DESSUS : c'est elle qui fait
    // autorité sur les produits. Une lecture EN ÉCHEC ne conclut rien (surtout
    // pas « le catalogue est vide ») : on garde ce qu'on a.
    if (catalogue?.status === 'ok') {
      applyRemoteCatalogue(catalogue.products);
      queueMissingProducts(m, catalogue.products);
    } else if (catalogue?.status === 'missing') {
      applyProductsSync({ relational: false });
    }
    // The blob may carry an old copy of the sessions: the table wins.
    if (sessionsRef.current) apply({ type: 'SET_SESSIONS', sessions: sessionsRef.current });

    clearCleanJournals();
    // Travail restauré du journal, ou saisi pendant la lecture : il part.
    if (engine.hasPending()) {
      if (!syncRef.current.pending) applySync({ pending: true });
      if (!saveTimer.current) scheduleSave();
    }
    refreshStatus();
    pumpRef.current();
  }, [
    engine, refreshStatus, syncSessions, schedulePump, applyRemoteCatalogue, queueMissingProducts,
    applyProductsSync, apply, clearCleanJournals, applySync, scheduleSave,
  ]);

  /**
   * File de lecture. La partie à l'écran passe tout de suite — y compris
   * pendant une longue lecture de fond, qui ne la retient jamais. Les autres
   * parties gérées suivent une à la fois, une fois le carburant chargé.
   */
  const pump = useCallback(() => {
    if (!mounted.current) return;
    for (const m of priorityRef.current) {
      if (!engine.isManaged(m) || loadingSet.current.has(m) || !engine.isStale(m)) continue;
      const wait = holdOff(m);
      if (wait > 0) { schedulePump(wait); continue; }
      void runLoad(m);
    }

    if (!bgAllowed.current) return;
    // Le fond attend que la partie à l'écran soit affichée : sur un lien lent,
    // les 5,4 Mo du Lavage préchargés en même temps ralentiraient la Cafétéria
    // attendue — et ne servent à rien tant qu'elle ne s'ouvre pas.
    if (priorityRef.current.some(m => engine.isManaged(m) && !engine.isLoaded(m))) return;
    const background = backgroundRef.current
      .filter(m => engine.isManaged(m) && !priorityRef.current.includes(m));
    if (background.some(m => loadingSet.current.has(m))) return;
    let staleLeft = false;
    for (const m of background) {
      const firstLoad = !engine.isLoaded(m);
      const stale = !firstLoad && engine.isStale(m);
      if (stale) staleLeft = true;
      if (!firstLoad && !(stale && bgDue.current)) continue;
      const wait = holdOff(m);
      if (wait > 0) { schedulePump(wait); return; }
      void runLoad(m);
      return;
    }
    if (!staleLeft) bgDue.current = false;
  }, [engine, holdOff, schedulePump, runLoad]);

  useEffect(() => { pumpRef.current = pump; }, [pump]);

  /** Une révision annoncée : la partie à l'écran est relue vite, les autres plus tard. */
  const onRevision = useCallback(() => {
    if (engine.staleModules(priorityRef.current).length) schedulePump(FOCUS_REFRESH_DELAY_MS);
    if (!bgTimer.current && backgroundRef.current.some(m => engine.isLoaded(m) && engine.isStale(m))) {
      bgTimer.current = setTimeout(() => {
        bgTimer.current = null;
        bgDue.current = true;
        pumpRef.current();
      }, BACKGROUND_REFRESH_MS);
    }
  }, [engine, schedulePump]);

  const reload = useCallback((m: ModuleKey) => {
    delete retryAt.current[m];
    delete loadErrors.current[m];
    refreshStatus();
    pumpRef.current();
  }, [refreshStatus]);

  /**
   * « Générer » : la révision du serveur d'abord (quelques octets), puis une
   * lecture des SEULES parties demandées, et seulement si elles ont changé.
   */
  const loadForReport = useCallback(async (wanted: readonly ModuleKey[]) => {
    const parts = wanted.filter(m => engine.isManaged(m));
    let error: string | null = null;
    if (parts.some(m => engine.isLoaded(m))) {
      const peek = await peekBizStoreRevStatus();
      if (peek.status === 'ok') engine.noteRev(peek.rev);
      else if (peek.status === 'error') error = readableBizError(peek.error);
    }
    const stale = engine.staleModules(parts);
    await Promise.all(stale.map(m => runLoad(m)));
    error = stale.map(m => loadErrors.current[m]).find(Boolean) ?? error;
    return { ready: parts.every(m => engine.isLoaded(m)), error };
  }, [engine, runLoad]);

  // Parties gérées et page affichée → ce qui se lit maintenant, et ce qui attend.
  useEffect(() => {
    engine.setManaged(managed);
    const priority = onReport ? [] : isModuleWorker ? managed : focus;
    priorityRef.current = priority;
    backgroundRef.current = preload && !onReport ? managed.filter(m => !priority.includes(m)) : [];
    refreshStatus();
    pump();
    if (engine.hasPending()) {
      if (!syncRef.current.pending) applySync({ pending: true });
      if (!saveTimer.current) scheduleSave();
    }
  }, [engine, managed, focus, isModuleWorker, preload, onReport, refreshStatus, pump, applySync, scheduleSave]);

  // Le fond n'est chargé qu'une fois le carburant arrivé : l'ouverture de
  // l'application ne partage plus son réseau avec les 6 Mo des parties.
  useEffect(() => {
    if (bgAllowed.current || appLoading) return;
    const allow = () => {
      if (bgAllowed.current) return;
      bgAllowed.current = true;
      pumpRef.current();
    };
    if (!appSyncing) { allow(); return; }
    const t = setTimeout(allow, BACKGROUND_START_FALLBACK_MS);
    return () => clearTimeout(t);
  }, [appLoading, appSyncing]);

  // État partagé — une vente faite sur un autre poste apparaît ici sans
  // rechargement, et le retour sur l'onglet sert de filet quand le temps réel
  // est bloqué par le réseau.
  //
  // La notification vient de `biz_store_meta` (id + rev, quelques octets) : le
  // blob lui-même n'est plus publié en temps réel. L'abonnement historique à
  // `biz_store` est conservé pour les bases où la migration
  // 2026-08-10_fast_role_lookup_and_light_biz_sync.sql n'est pas encore
  // passée. L'écho de NOS propres enregistrements ne fait rien relire.
  useEffect(() => {
    const onChange = (payload: { new: unknown }) => {
      engine.noteRev(revOf((payload.new as { rev?: unknown } | null)?.rev));
      onRevision();
    };
    const unsubMeta = subscribeTable('biz_store_meta', onChange);
    const unsubLegacy = subscribeTable('biz_store', onChange);
    // Retour sur l'onglet : un coup d'œil à la révision seule (quelques octets).
    const onFocus = async () => {
      if (!MODULE_KEYS.some(m => engine.isLoaded(m))) return;
      const peek = await peekBizStoreRevStatus();
      if (peek.status !== 'ok' || !mounted.current) return;
      engine.noteRev(peek.rev);
      onRevision();
    };
    window.addEventListener('focus', onFocus);
    return () => { unsubMeta(); unsubLegacy(); window.removeEventListener('focus', onFocus); };
  }, [engine, onRevision]);

  // Catalogue partagé — un produit créé ou réapprovisionné sur un autre poste
  // arrive ici sans rechargement, et sans faire relire la partie.
  //
  // Une SUPPRESSION n'est pas appliquée depuis cet évènement : c'est la pierre
  // tombale du blob qui la porte (elle seule empêche la ligne de revenir à la
  // fusion suivante), et elle arrive par la notification de révision.
  useEffect(() => {
    const onRow = (payload: { new: unknown }) => {
      const row = payload.new as { id?: string; module_key?: string; data?: BizProduct } | null;
      if (!row?.id || !row?.data) return;
      const key = asModuleKey(row.module_key);
      if (!key || !engine.isLoaded(key)) return;   // arrivera avec la lecture de la partie
      applyRemoteCatalogue({
        cafeteria: [], lavage: [], [key]: [{ ...row.data, id: row.id }],
      } as Record<ModuleKey, BizProduct[]>);
    };
    const unsub = subscribeTable('biz_products', onRow);
    // Filet quand le websocket est bloqué (réseau d'entreprise) : au retour sur
    // l'onglet, on relit le catalogue — quelques dizaines de kilo-octets.
    const onFocus = async () => {
      if (!productsSyncRef.current.relational || !MODULE_KEYS.some(m => engine.isLoaded(m))) return;
      const res = await loadBizProducts();
      if (!mounted.current) return;
      if (res.status === 'ok') applyRemoteCatalogue(res.products);
      else if (res.status === 'missing') applyProductsSync({ relational: false });
    };
    window.addEventListener('focus', onFocus);
    return () => { unsub(); window.removeEventListener('focus', onFocus); };
  }, [engine, applyRemoteCatalogue, applyProductsSync]);

  // Sessions de travail — chaque poste voit en direct l'ouverture / la clôture
  // des autres employés sans jamais écraser leurs lignes.
  useEffect(() => {
    const unsub = subscribeTable('biz_sessions', () => { if (sessionsStarted.current) void syncSessions(); });
    // Filet quand le websocket est bloqué (réseau d'entreprise) : au retour sur
    // l'onglet, on relit la table.
    const onFocus = () => { if (sessionsStarted.current) void syncSessions(); };
    window.addEventListener('focus', onFocus);
    return () => { unsub(); window.removeEventListener('focus', onFocus); };
  }, [syncSessions]);

  // Fermeture / changement d'onglet : dernière chance d'envoyer — et ce qui
  // n'aurait pas le temps de partir est gardé dans le journal du navigateur,
  // puis rejoué au prochain démarrage.
  useEffect(() => {
    const leave = () => {
      if (productQueue.current.size) void runProductPushRef.current();
      if (!engine.hasPending()) return;
      writeJournals();
      void runSaveRef.current();
    };
    const onHide = () => { if (document.visibilityState === 'hidden') leave(); };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', leave);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', leave);
    };
  }, [engine, writeJournals]);

  // Fermeture du magasin (déconnexion, changement d'utilisateur) : ce qui
  // attend encore d'être envoyé est gardé dans le journal.
  useEffect(() => () => { if (engine.hasPending()) writeJournals(); }, [engine, writeJournals]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (saveTimer.current) clearTimeout(saveTimer.current);
      if (productTimer.current) clearTimeout(productTimer.current);
      if (pumpTimer.current) clearTimeout(pumpTimer.current);
      if (bgTimer.current) clearTimeout(bgTimer.current);
    };
  }, []);

  const value = useMemo(
    () => ({ state, dispatch: dispatchSync, flush, waitFor, sync, confirmProduct, productsSync, modules, focus, reload, loadForReport }),
    [state, dispatchSync, flush, waitFor, sync, confirmProduct, productsSync, modules, focus, reload, loadForReport],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

// ─── Scoped hook ─────────────────────────────────────────────────────────────────
export interface BizApi {
  /** Partie visée par cette instance de l'API. */
  module: ModuleKey;
  state: ModuleState;
  all: BizState;
  add: (coll: BizCollection, item: any) => void;
  update: (coll: BizCollection, item: any) => void;
  remove: (coll: BizCollection, id: string) => void;
  set: (coll: BizCollection, items: any[]) => void;
  patch: (patch: Partial<ModuleState>) => void;
  /**
   * Force l'enregistrement immédiat et ATTEND le verdict du serveur. À utiliser
   * dès qu'une création doit être certaine (produit, achat…) : tant que ceci n'a
   * pas rendu `{ ok: true }`, la ligne n'existe que dans ce navigateur.
   */
  flush: () => Promise<SaveOutcome>;
  /**
   * Ajoute une ligne puis attend sa confirmation par le serveur. Un PRODUIT est
   * écrit dans sa propre table (`biz_products`) : quelques centaines d'octets,
   * un verdict en une fraction de seconde — au lieu des 665 Ko du blob, qui
   * expiraient au bout de huit secondes.
   */
  addAndConfirm: (coll: BizCollection, item: any) => Promise<SaveOutcome>;
  /** Idem pour une modification : la ligne part et on attend le verdict. */
  updateAndConfirm: (coll: BizCollection, item: any) => Promise<SaveOutcome>;
}

export function useBiz(module: ModuleKey): BizApi {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useBiz must be used within <BizProvider>');
  const { state, dispatch, flush, waitFor, confirmProduct } = ctx;
  return useMemo<BizApi>(() => {
    /** Écriture confirmée d'une ligne, quelle que soit sa collection. */
    const writeAndConfirm = async (
      mode: 'add' | 'update', coll: BizCollection, item: any,
    ): Promise<SaveOutcome> => {
      if (coll === 'products' && item?.id) return confirmProduct(module, item, mode);
      // L'horodatage est fixé ICI : c'est lui qui permet de reconnaître, dans
      // l'état rendu, la version qu'on vient d'écrire. Attendre la seule
      // présence de l'id ne suffisait pas pour une MODIFICATION — l'ancienne
      // version était déjà là, l'envoi partait sans la nouvelle et annonçait
      // pourtant « enregistré ».
      const at = nowIso();
      dispatch({ type: mode === 'add' ? 'ADD' : 'UPDATE', module, coll, item, at });
      const seen = await waitFor(s => (s[module][coll] as any[])
        .some(x => x?.id === item?.id && x?.[STAMP] === at));
      if (!seen) return { ok: false, error: "L'écriture n'a pas été prise en compte à temps" };
      return flush();
    };

    return {
      module,
      state: state[module],
      all: state,
      add: (coll, item) => dispatch({ type: 'ADD', module, coll, item }),
      update: (coll, item) => dispatch({ type: 'UPDATE', module, coll, item }),
      remove: (coll, id) => dispatch({ type: 'DELETE', module, coll, id }),
      set: (coll, items) => dispatch({ type: 'SET', module, coll, items }),
      patch: (p) => dispatch({ type: 'PATCH', module, patch: p }),
      flush,
      addAndConfirm: (coll, item) => writeAndConfirm('add', coll, item),
      updateAndConfirm: (coll, item) => writeAndConfirm('update', coll, item),
    };
  }, [state, module, dispatch, flush, waitFor, confirmProduct]);
}

// Read-only access to the whole store (used by the General Reports page).
export function useBizAll(): BizState {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useBizAll must be used within <BizProvider>');
  return ctx.state;
}

/** État de la synchronisation — affiché là où une perte serait grave. */
export function useBizSync(): BizSyncState & { flush: () => Promise<SaveOutcome> } {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useBizSync must be used within <BizProvider>');
  return { ...ctx.sync, flush: ctx.flush };
}

/**
 * État d'écriture du catalogue. `pending` porte les fiches dont la base n'a pas
 * encore accusé réception : c'est LA question que pose l'onglet « Brouillons ».
 */
export function useBizProductsSync(): BizProductsSync {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useBizProductsSync must be used within <BizProvider>');
  return ctx.productsSync;
}

export function useBizReset() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useBizReset must be used within <BizProvider>');
  return () => ctx.dispatch({ type: 'RESET' });
}

/**
 * Lecture d'une partie — pour ne jamais présenter une partie pas encore lue
 * comme une partie vide (un stock « à zéro » qui n'est qu'en chargement).
 */
export function useBizModuleStatus(module: ModuleKey): BizModuleStatus & { retry: () => void } {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useBizModuleStatus must be used within <BizProvider>');
  const status = ctx.modules[module];
  const { reload } = ctx;
  return useMemo(() => ({ ...status, retry: () => reload(module) }), [status, reload, module]);
}

/** Lecture à la demande des écrans de rapports, et l'état de chaque partie. */
export function useBizReportLoader() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useBizReportLoader must be used within <BizProvider>');
  return { modules: ctx.modules, loadForReport: ctx.loadForReport };
}

/** Les parties qu'affiche la page courante et qui ne sont pas encore lues. */
export function useBizFocusStatus(): { waiting: ModuleKey[]; loading: boolean; error: string | null; retry: () => void } {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useBizFocusStatus must be used within <BizProvider>');
  const { focus, modules, reload } = ctx;
  return useMemo(() => {
    const waiting = focus.filter(m => !modules[m].loaded);
    return {
      waiting,
      loading: waiting.some(m => modules[m].loading),
      error: waiting.map(m => modules[m].error).find((e): e is string => !!e) ?? null,
      retry: () => waiting.forEach(m => reload(m)),
    };
  }, [focus, modules, reload]);
}
