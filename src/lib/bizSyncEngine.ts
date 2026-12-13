/**
 * ─── Synchronisation PAR PARTIE de l'état partagé (Cafétéria / Lavage) ────────
 *
 *  LE PROBLÈME
 *  Tout ce que contiennent la Cafétéria et le Lavage tient dans UNE ligne JSON
 *  (`biz_store`) de 6,2 Mo, dont ~5,4 Mo pour le seul Lavage (ventes et
 *  interventions). Chaque poste la téléchargeait EN ENTIER :
 *    • à l'ouverture — la Cafétéria restait vide tant que les 6,2 Mo du
 *      Lavage n'étaient pas arrivés ;
 *    • après CHAQUE enregistrement de n'importe quel poste : une vente au
 *      Lavage faisait retélécharger 6,2 Mo à la caisse de la Cafétéria, puis
 *      tout fusionner et tout redessiner. En pleine activité, sans arrêt.
 *  Et ce téléchargement partageait le réseau avec le démarrage du carburant,
 *  qu'il faisait échouer par dépassement de délai.
 *
 *  CE QUE FAIT CE MODULE — sans rien changer côté serveur
 *  PostgREST sait lire UNE branche d'une colonne JSON
 *  (`select=rev,cafeteria:state->cafeteria`). Chaque partie est donc lue,
 *  suivie et enregistrée SÉPARÉMENT :
 *    • la partie à l'écran est lue d'abord, et seule — ~0,8 Mo pour la
 *      Cafétéria au lieu de 6,2 Mo ;
 *    • chaque partie retient la révision à laquelle elle a été lue
 *      (`modRev`) : une révision annoncée ne fait relire que les parties
 *      réellement affichées ;
 *    • un employé d'une partie ne télécharge JAMAIS l'autre.
 *
 *  POURQUOI C'EST SÛR — le contrôle de révision reste entier
 *  Le serveur n'applique un delta que sur la révision EXACTE annoncée
 *  (`biz_store_save_delta`). Avant d'écrire, on lit donc la révision courante
 *  (quelques octets) et l'on relit, à cette révision, toutes les parties qu'on
 *  s'apprête à modifier. Le delta ne contient QUE ces parties : le serveur ne
 *  touche pas aux autres. Les lignes non envoyées sont donc identiques des
 *  deux côtés, exactement comme avant.
 *
 *  L'envoi COMPLET (rare : garde-fou du delta, fonction absente, base non
 *  migrée) relit TOUTES les parties à une même révision avant d'écrire — il
 *  n'écrit jamais une partie qu'il n'a pas lue. Une partie que ce poste ne
 *  gère pas repart telle que le serveur l'a rendue, sans être touchée.
 *
 *  Et plus jamais d'écrasement aveugle : l'ancien code, quand la lecture du
 *  serveur échouait, finissait par un envoi complet SANS révision — que le
 *  serveur accepte sans condition — et pouvait remplacer 6 Mo de données par
 *  la copie locale. Ici, sans lecture réussie, rien n'est écrit : l'erreur
 *  remonte et l'envoi est retenté plus tard.
 * ──────────────────────────────────────────────────────────────────────────────
 */
import { BizState, ModuleKey, ModuleState } from './bizConfig';
import { MODULE_KEYS, mergeModuleShared, adoptServerSettings, SyncModuleState } from './bizSync';
import { computeBizDelta, countsMatch, isEmptyDelta, BizDelta } from './bizDelta';
import { EMPTY_MODULE } from './bizSeed';

/** Révision courante de la ligne partagée. `rev: null` ⇒ colonne absente (base non migrée). */
export type BizPeek =
  | { status: 'ok'; rev: number | null }
  | { status: 'absent' }
  | { status: 'error'; error: string };

/** Lecture de quelques parties, toutes à UNE même révision (une seule requête). */
export type BizModulesRead =
  | { status: 'ok'; rev: number | null; modules: Partial<Record<ModuleKey, unknown>> }
  | { status: 'absent' }
  | { status: 'error'; error: string };

export interface BizWriteResult {
  ok: boolean;
  rev?: number | null;
  conflict?: boolean;
  remote?: { state: any; rev: number | null };
  needFull?: boolean;
  counts?: unknown;
  error?: string;
}

/** Ce que le moteur demande au serveur — remplaçable par un faux serveur en test. */
export interface BizServer {
  peekRev(): Promise<BizPeek>;
  readModules(modules: ModuleKey[]): Promise<BizModulesRead>;
  saveDelta(delta: BizDelta, baseRev: number): Promise<BizWriteResult>;
  saveFull(state: BizState, baseRev: number | null): Promise<BizWriteResult>;
}

/** Ce que le moteur demande à l'écran. */
export interface BizEngineHost {
  /** État courant, à jour même entre deux rendus. */
  getLocal(): BizState;
  /** Remplace l'état courant par une valeur déjà fusionnée. */
  setLocal(next: BizState): void;
  /** Normalise une partie lue sur le serveur (migrations des anciennes versions). */
  migrateModule(key: ModuleKey, raw: unknown): ModuleState;
}

export interface BizSyncOutcome {
  ok: boolean;
  error?: string;
}

/** Refusions autorisées quand un autre poste écrit en même temps. */
const MAX_ATTEMPTS = 5;

export class BizSyncEngine {
  /** Ce que le serveur porte pour chaque partie, à la révision `modRev`. */
  private baseline: Partial<Record<ModuleKey, ModuleState>> = {};
  /** Révision à laquelle `baseline` est exacte (`null` : base sans révision). */
  private modRev: Partial<Record<ModuleKey, number | null>> = {};
  /**
   * Dernier objet LOCAL de chaque partie dont le serveur a tout reçu. Tant
   * que l'état local pointe ailleurs, il reste du travail à envoyer — test
   * par référence, gratuit à chaque rendu.
   */
  private confirmed: Partial<Record<ModuleKey, ModuleState>> = {};
  private loaded = new Set<ModuleKey>();
  private managed = new Set<ModuleKey>(MODULE_KEYS);
  /** Plus haute révision connue (annonces temps réel, lectures, écritures). */
  private latestRev: number | null = null;
  /** Aucune ligne côté serveur : le premier enregistrement la créera. */
  private rowAbsent = false;
  /** Colonne `rev` absente : pas de delta possible, envoi complet. */
  private legacy = false;
  /** Fonction différentielle absente : envoi complet. */
  private deltaMissing = false;
  /** Un seul enregistrement à la fois : jamais deux envois bâtis sur la même base. */
  private chain: Promise<unknown> = Promise.resolve();
  /**
   * Lectures en cours, par partie. Un enregistrement qui trouve sa partie en
   * cours de lecture ATTEND cette lecture au lieu d'en relancer une : le
   * premier chargement du Lavage (5 Mo) n'est jamais téléchargé deux fois.
   */
  private inflight = new Map<ModuleKey, Promise<BizModulesRead>>();
  /**
   * NOS écritures différentielles récentes : révision de départ → révision
   * obtenue et parties touchées. Une partie lue juste avant l'une d'elles, et
   * qu'elle ne touchait pas, est toujours exacte après : inutile de la relire.
   */
  private ownWrites = new Map<number, { to: number; scope: ReadonlySet<ModuleKey> }>();

  constructor(private server: BizServer, private host: BizEngineHost, initial: BizState) {
    for (const m of MODULE_KEYS) this.confirmed[m] = initial[m];
  }

  // ── Parties gérées par ce poste ──────────────────────────────────────────
  /**
   * Un employé de la Cafétéria ne gère QUE la Cafétéria : l'autre partie
   * n'est ni lue, ni fusionnée, ni écrite depuis ce poste.
   */
  setManaged(modules: readonly ModuleKey[]): void {
    this.managed = new Set(modules.filter(m => MODULE_KEYS.includes(m)));
  }
  isManaged(m: ModuleKey): boolean { return this.managed.has(m); }
  managedModules(): ModuleKey[] { return MODULE_KEYS.filter(m => this.managed.has(m)); }
  isLoaded(m: ModuleKey): boolean { return this.loaded.has(m); }

  // ── Travail en attente ───────────────────────────────────────────────────
  dirtyModules(state: BizState = this.host.getLocal()): ModuleKey[] {
    return this.managedModules().filter(m => state[m] !== this.confirmed[m]);
  }
  hasPending(state?: BizState): boolean {
    return this.dirtyModules(state).length > 0;
  }
  /**
   * Un changement local qui n'a PAS à repartir vers le blob (catalogue relu de
   * sa table, sessions…) : une partie propre avant le reste propre après.
   */
  adoptIfClean(prev: BizState, next: BizState): void {
    for (const m of MODULE_KEYS) if (prev[m] === this.confirmed[m]) this.confirmed[m] = next[m];
  }

  // ── Révisions ────────────────────────────────────────────────────────────
  /** Une révision annoncée (temps réel, coup d'œil) : retenue pour `isStale`. */
  noteRev(rev: unknown): void {
    if (typeof rev !== 'number' || !Number.isFinite(rev)) return;
    if (this.latestRev === null || rev > this.latestRev) this.latestRev = rev;
  }
  /** La partie doit-elle être relue pour refléter le serveur ? */
  isStale(m: ModuleKey): boolean {
    if (!this.loaded.has(m)) return true;
    const r = this.modRev[m];
    if (r === undefined) return true;
    if (r === null) {
      // Base sans révision : on ne sait jamais. Ligne absente au chargement :
      // une révision annoncée depuis veut dire qu'elle existe maintenant.
      return this.legacy || (this.rowAbsent && this.latestRev !== null);
    }
    return this.latestRev !== null && r < this.latestRev;
  }
  staleModules(modules: readonly ModuleKey[]): ModuleKey[] {
    return modules.filter(m => this.managed.has(m) && this.isStale(m));
  }

  // ── Lecture ──────────────────────────────────────────────────────────────
  /**
   * Met ces parties à jour : celles qui sont périmées (jamais lues, ou une
   * révision plus récente a été annoncée) sont lues en UNE requête et
   * FUSIONNÉES dans l'état local ; les autres ne coûtent rien.
   *
   * Hors de la file des enregistrements : une longue lecture de fond ne
   * retient jamais l'envoi d'une vente. C'est sûr parce que chaque décision
   * d'écriture est revérifiée par la révision du serveur (voir `saveNow`).
   */
  async refresh(modules: readonly ModuleKey[]): Promise<BizSyncOutcome> {
    const wanted = modules.filter(m => this.managed.has(m));
    if (wanted.some(m => this.inflight.has(m))) await this.settleReads(wanted);
    const todo = wanted.filter(m => this.isStale(m));
    if (!todo.length) return { ok: true };
    const res = await this.read(todo);
    if (res.status === 'error') return { ok: false, error: res.error };
    if (res.status === 'absent') {
      // Installation neuve : rien à lire, le premier enregistrement créera la ligne.
      this.rowAbsent = true;
      for (const m of todo) {
        this.baseline[m] = EMPTY_MODULE();
        this.modRev[m] = null;
        this.loaded.add(m);
      }
      return { ok: true };
    }
    this.rowAbsent = false;
    this.absorb(res.rev, todo.map(m => [m, res.modules[m]] as [ModuleKey, unknown]));
    return { ok: true };
  }

  /** Lecture suivie : visible de `settleReads` tant qu'elle n'a pas abouti. */
  private read(modules: readonly ModuleKey[]): Promise<BizModulesRead> {
    const p = this.server.readModules([...modules]);
    for (const m of modules) this.inflight.set(m, p);
    const done = () => { for (const m of modules) if (this.inflight.get(m) === p) this.inflight.delete(m); };
    p.then(done, done);
    return p;
  }

  /** Attend les lectures en cours de ces parties (leur issue importe peu ici). */
  private async settleReads(modules: readonly ModuleKey[]): Promise<void> {
    const running = [...new Set(modules.map(m => this.inflight.get(m)).filter(Boolean))];
    if (running.length) await Promise.allSettled(running);
  }

  /**
   * Pose la version du serveur comme base de ces parties et la fusionne dans
   * l'état local — jamais l'inverse : ce qui a été saisi ici et n'est pas
   * encore parti survit à la fusion et repartira.
   */
  private absorb(rev: number | null, entries: [ModuleKey, unknown][]): void {
    if (rev === null) this.legacy = true;
    else { this.legacy = false; this.noteRev(rev); }

    const local = this.host.getLocal();
    let next: BizState = local;
    const wasClean = new Set<ModuleKey>();
    for (const [m, raw] of entries) {
      const remote = this.host.migrateModule(m, raw);
      const first = !this.loaded.has(m);
      this.baseline[m] = remote;
      this.modRev[m] = this.fastForward(m, rev);
      this.loaded.add(m);
      if (local[m] === this.confirmed[m]) wasClean.add(m);
      let merged = mergeModuleShared(local[m] as SyncModuleState, remote as SyncModuleState) as ModuleState;
      // Premier chargement : la partie locale part de valeurs par défaut (ou
      // d'un journal), pas d'une copie du serveur — ses réglages SANS
      // horodatage ne valent rien face à ceux du serveur.
      if (first) merged = adoptServerSettings(merged as SyncModuleState, local[m] as SyncModuleState, remote as SyncModuleState) as ModuleState;
      if (merged !== local[m]) {
        if (next === local) next = { ...local };
        next[m] = merged;
      }
    }
    if (next !== local) this.host.setLocal(next);

    for (const [m] of entries) {
      // Rien n'attendait d'être envoyé : la fusion EST ce que porte le serveur.
      if (wasClean.has(m)) { this.confirmed[m] = next[m]; continue; }
      // Sinon : le local apporte-t-il vraiment quelque chose au serveur ?
      if (next[m] === this.confirmed[m]) continue;
      const plan = computeBizDelta(this.baselineState(), next, [m]);
      if (plan && isEmptyDelta(plan)) this.confirmed[m] = next[m];
    }
  }

  private baselineState(): BizState {
    const out: any = {};
    for (const m of MODULE_KEYS) out[m] = this.baseline[m] ?? EMPTY_MODULE();
    return out as BizState;
  }

  /**
   * Ce que cette partie porte de plus que le serveur, sous forme d'une partie
   * INCOMPLÈTE (seulement les lignes changées, les pierres tombales et les
   * réglages) — refusionnable telle quelle par `mergeModuleState`. Sert au
   * journal local : rien d'enregistré ne se perd si la page se ferme hors ligne.
   * `null` : rien en attente, ou partie jamais lue (sa base est inconnue).
   */
  pendingPartial(m: ModuleKey): Partial<SyncModuleState> | null {
    if (!this.managed.has(m) || !this.loaded.has(m)) return null;
    const local = this.host.getLocal();
    if (local[m] === this.confirmed[m]) return null;
    const plan = computeBizDelta(this.baselineState(), local, [m]);
    if (!plan) return local[m] as SyncModuleState;      // trop différent pour un delta : tout
    if (isEmptyDelta(plan)) return null;
    const out: any = {};
    for (const [coll, rows] of Object.entries(plan.delta.upserts[m] || {})) out[coll] = rows;
    const tombs = plan.delta.deletes[m]?.tombstones;
    if (tombs && Object.keys(tombs).length) out.deletedIds = tombs;
    Object.assign(out, plan.delta.scalars[m] || {});
    return out;
  }

  // ── Écriture ─────────────────────────────────────────────────────────────
  /** Envoie ce qui a changé ; rend le verdict du serveur. */
  save(): Promise<BizSyncOutcome> {
    return this.exclusive(() => this.saveNow());
  }

  private async saveNow(): Promise<BizSyncOutcome> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      if (!this.dirtyModules().length) return { ok: true };
      // Une partie en cours de chargement : on attend cette lecture plutôt que
      // d'en lancer une seconde, identique.
      await this.settleReads(this.dirtyModules());
      if (!this.dirtyModules().length) return { ok: true };
      if (this.legacy || this.rowAbsent || this.deltaMissing) return this.saveFullNow();

      // 1. Révision courante du serveur — quelques octets.
      const peek = await this.server.peekRev();
      if (peek.status === 'error') return { ok: false, error: peek.error };
      if (peek.status === 'absent') { this.rowAbsent = true; return this.saveFullNow(); }
      if (peek.rev === null) { this.legacy = true; return this.saveFullNow(); }
      this.noteRev(peek.rev);
      let rev = peek.rev;

      // 2. Chaque partie à envoyer doit être connue À CETTE révision : sinon
      //    on la relit — toutes ensemble, pour qu'elles partagent la même.
      const dirty = this.dirtyModules();
      if (dirty.some(m => this.modRev[m] !== rev)) {
        const res = await this.read(dirty);
        if (res.status === 'error') return { ok: false, error: res.error };
        if (res.status === 'absent') { this.rowAbsent = true; return this.saveFullNow(); }
        if (res.rev === null) { this.legacy = true; return this.saveFullNow(); }
        this.absorb(res.rev, dirty.map(m => [m, res.modules[m]] as [ModuleKey, unknown]));
        rev = res.rev;
      }

      // 3. Le delta des SEULES parties modifiées.
      const scope = this.dirtyModules();
      if (!scope.length) return { ok: true };
      if (scope.some(m => this.modRev[m] !== rev)) continue;   // la fusion a changé la donne : on reprend
      const candidate = this.host.getLocal();
      const plan = computeBizDelta(this.baselineState(), candidate, scope);
      if (!plan) return this.saveFullNow();                    // garde-fou du delta
      if (isEmptyDelta(plan)) {
        // Le serveur a déjà tout : rien à écrire, aucune révision consommée.
        for (const m of scope) this.confirmed[m] = candidate[m];
        return { ok: true };
      }

      const result = await this.server.saveDelta(plan.delta, rev);
      if (result.ok) {
        const newRev = typeof result.rev === 'number' ? result.rev : null;
        if (!countsMatch(plan.counts, result.counts)) {
          // Le delta est passé, mais le serveur ne porte pas les comptes
          // attendus (doublon hérité, ligne sans identifiant…) : un écart
          // qu'aucun delta ne voit. Comme avant, on réécrit tout — relu à une
          // même révision — et l'écart disparaît pour de bon, au lieu de
          // coûter une relecture à chaque vente.
          console.warn('[biz] delta : comptes inattendus — réécriture complète');
          for (const m of scope) this.modRev[m] = undefined;
          this.noteRev(newRev);
          return this.saveFullNow();
        }
        this.confirmSaved(scope, candidate, rev, newRev);
        return { ok: true };
      }
      if (result.conflict) {
        // Un autre poste a écrit entre notre lecture et notre envoi. La
        // réponse porte TOUT l'état courant : on fusionne les parties gérées
        // et on rejoue, sans relire.
        const remote = result.remote;
        if (remote?.state && typeof remote.state === 'object' && typeof remote.rev === 'number') {
          this.absorb(remote.rev, this.managedModules().map(m => [m, remote.state[m]] as [ModuleKey, unknown]));
        } else {
          for (const m of scope) this.modRev[m] = undefined;
        }
        continue;
      }
      if (result.needFull) { this.deltaMissing = true; return this.saveFullNow(); }
      return { ok: false, error: result.error || 'Enregistrement impossible' };
    }
    return { ok: false, error: 'Conflit persistant avec un autre poste — nouvel essai automatique' };
  }

  /** Le serveur porte maintenant `candidate` pour ces parties, à `newRev`. */
  private confirmSaved(scope: ModuleKey[], candidate: BizState, baseRev: number, newRev: number | null): void {
    for (const m of scope) {
      // Une relecture faite PENDANT l'envoi a déjà posé une base plus récente
      // (qui contient notre écriture) : on la garde.
      if (this.newerThan(m, newRev)) continue;
      this.baseline[m] = candidate[m];
      this.modRev[m] = newRev;
      this.confirmed[m] = candidate[m];
    }
    // Le delta ne touchait QUE `scope` : une autre partie exacte à `baseRev`
    // l'est toujours à `newRev` — et une lecture encore en vol le saura aussi.
    this.rememberWrite(baseRev, newRev, scope);
    for (const m of MODULE_KEYS) {
      if (!scope.includes(m) && this.loaded.has(m) && this.modRev[m] === baseRev) this.modRev[m] = newRev;
    }
    this.noteRev(newRev);
  }

  /** Révision jusqu'où la partie `m`, exacte à `rev`, l'est restée (nos seules écritures ailleurs). */
  private fastForward(m: ModuleKey, rev: number | null): number | null {
    let r = rev;
    for (let hops = 0; typeof r === 'number' && hops < 64; hops++) {
      const w = this.ownWrites.get(r);
      if (!w || w.scope.has(m)) break;
      r = w.to;
    }
    return r;
  }

  private rememberWrite(from: number, to: number | null, scope: readonly ModuleKey[]): void {
    if (typeof to !== 'number') return;
    this.ownWrites.set(from, { to, scope: new Set(scope) });
    // Quelques dizaines suffisent : une lecture ne reste pas en vol plus longtemps.
    if (this.ownWrites.size > 64) {
      const oldest = Math.min(...this.ownWrites.keys());
      this.ownWrites.delete(oldest);
    }
  }

  private newerThan(m: ModuleKey, rev: number | null): boolean {
    const known = this.modRev[m];
    return typeof known === 'number' && typeof rev === 'number' && known > rev;
  }

  /**
   * Envoi COMPLET — le chemin rare. Toutes les parties sont relues à UNE même
   * révision avant d'écrire : une partie gérée y est fusionnée avec le local,
   * une partie non gérée repart exactement telle que le serveur l'a rendue.
   * Sans lecture réussie, RIEN n'est écrit.
   */
  private async saveFullNow(): Promise<BizSyncOutcome> {
    // Après un refus, la réponse du serveur porte déjà tout l'état courant.
    let known: BizModulesRead | null = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const res = known ?? await this.read([...MODULE_KEYS]);
      known = null;
      if (res.status === 'error') return { ok: false, error: res.error };

      let candidate: BizState;
      let baseRev: number | null;
      if (res.status === 'absent') {
        // Aucune ligne : premier enregistrement de cette installation.
        candidate = this.host.getLocal();
        baseRev = null;
      } else {
        this.rowAbsent = false;
        this.absorb(res.rev, this.managedModules().map(m => [m, res.modules[m]] as [ModuleKey, unknown]));
        const merged = this.host.getLocal();
        const out: any = { ...merged };
        for (const m of MODULE_KEYS) {
          if (!this.managed.has(m)) out[m] = this.host.migrateModule(m, res.modules[m]);
        }
        candidate = out as BizState;
        baseRev = res.rev;
      }

      const result = await this.server.saveFull(candidate, baseRev);
      if (result.ok) {
        this.rowAbsent = false;
        const newRev = typeof result.rev === 'number' ? result.rev : null;
        if (newRev === null) this.legacy = true;
        for (const m of this.managedModules()) {
          if (this.newerThan(m, newRev)) continue;
          this.baseline[m] = candidate[m];
          this.modRev[m] = newRev;
          this.confirmed[m] = candidate[m];
          this.loaded.add(m);
        }
        this.noteRev(newRev);
        return { ok: true };
      }
      if (result.conflict) {
        // Refusionné au tour suivant, jamais écrasé.
        const remote = result.remote;
        if (remote?.state && typeof remote.state === 'object') {
          known = { status: 'ok', rev: typeof remote.rev === 'number' ? remote.rev : null, modules: remote.state };
        }
        continue;
      }
      return { ok: false, error: result.error || 'Enregistrement impossible' };
    }
    return { ok: false, error: 'Conflit persistant avec un autre poste — nouvel essai automatique' };
  }

  private exclusive<T>(job: () => Promise<T>): Promise<T> {
    const run = this.chain.then(job, job);
    this.chain = run.catch(() => undefined);
    return run;
  }
}
