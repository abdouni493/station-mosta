/** Shared read budget: no automatic replay, at most three network reads.
 * Keys are private to memory (including auth scope); never logged or persisted.
 */
export class RequestGate {
  private active = 0;
  private waiting: (() => void)[] = [];
  private pending = new Map<string, Promise<unknown>>();
  private failures = 0;
  private until = 0;
  private probe = false;
  readonly metrics = { started: 0, shared: 0, rejected: 0, peak: 0 };
  constructor(private limit = 3, private now = () => Date.now(), private cooldownMs = 30_000) {}
  async run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const existing = this.pending.get(key);
    if (existing) { this.metrics.shared++; return existing as Promise<T>; }
    const task = this.execute(work);
    this.pending.set(key, task);
    try { return await task; } finally { this.pending.delete(key); }
  }
  private async execute<T>(work: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>(r => this.waiting.push(r));
    else this.active++;
    let probing = false;
    try {
      if (this.until && (this.now() < this.until || this.probe)) {
        this.metrics.rejected++;
        throw new Error(`Backend cooling down; retry in ${Math.round(this.cooldownMs / 1000)} seconds`);
      }
      probing = !!this.until;
      if (probing) this.probe = true;
      this.metrics.started++;
      this.metrics.peak = Math.max(this.metrics.peak, this.active);
      try {
        const value = await work();
        if (probing || !this.until) { this.failures = 0; this.until = 0; }
        return value;
      } catch (e) {
        if (++this.failures >= 2 || probing) this.until = this.now() + this.cooldownMs;
        throw e;
      }
    } finally {
      if (probing) this.probe = false;
      const next = this.waiting.shift();
      if (next) next(); else this.active--;
    }
  }
}
/** Bulk/background reads: table pages, the phase-2 slices, polling. */
export const backendReads = new RequestGate();

/**
 * Startup-critical reads — the signed-in user's role and the phase-1 bundle —
 * get their OWN budget and their OWN circuit.
 *
 * With a single shared gate, two failures ANYWHERE cooled down EVERYTHING for
 * 30 s. So a background phase-2 read that hit the 8 s `statement_timeout` made
 * the very next login report «Backend cooling down; retry in 30 seconds» for
 * `app_bootstrap_phase1` — a 31 ko request measured at 274 ms, which had
 * nothing to do with the timeout. Separating the circuits is what stops a
 * slow background read from locking people out, and the protection itself is
 * unchanged: if the backend really is down, phase 1 fails on its own and trips
 * its own circuit.
 */
export const criticalReads = new RequestGate(2);

/**
 * Lectures des PARTIES (Cafétéria, Lavage) : `biz_store`, `biz_store_meta`,
 * `biz_products`, `biz_sessions` — leur PROPRE budget et leur PROPRE
 * disjoncteur.
 *
 * Elles partageaient les trois places de `backendReads` avec les tranches de
 * démarrage. La ligne `biz_store` pèse 6,2 Mo : sa lecture occupait une place
 * pendant des secondes, et un ou deux délais dépassés d'un côté ouvraient le
 * disjoncteur de l'AUTRE. Les relectures de secours de la phase 2 échouaient
 * alors toutes d'un coup — « Backend cooling down » — et le démarrage
 * s'arrêtait sur « Erreur de chargement : Erreur inconnue », alors que la base
 * répondait. Séparées, une lecture lente de la Cafétéria ne bloque plus le
 * carburant, et inversement ; la protection reste entière de chaque côté.
 */
export const bizReads = new RequestGate(3);

/**
 * Lecture d'UNE partie entière (`biz_store?select=rev,lavage:state->lavage`) :
 * un budget et un disjoncteur PAR PARTIE.
 *
 * Le Lavage pèse 5,4 Mo. Sur le lien lent d'une station, sa lecture de fond
 * (préchargée pour l'administrateur pendant qu'il est à la Cafétéria) peut
 * dépasser son délai ; avec un seul disjoncteur pour toutes les parties, deux
 * échecs de cette lecture-là bloquaient 30 s la Cafétéria affichée à l'écran —
 * sa relecture, et le coup d'œil à la révision qui précède chaque
 * enregistrement de vente. Chaque partie a maintenant le sien : le Lavage peut
 * échouer sans rien retenir de la Cafétéria, et inversement. Les petites
 * lectures communes (révision, catalogue, sessions) restent sur `bizReads`.
 *
 * Refroidissement de 10 s au lieu de 30 : une seule lecture par partie est
 * protégée ici (une sonde toutes les 10 s au pire), et c'est l'écran qu'un
 * caissier attend — il ne doit pas rester une minute bloqué après deux
 * erreurs passagères.
 */
const PART_COOLDOWN_MS = 10_000;
const partGates = new Map<string, RequestGate>();
export function bizPartReads(part: string): RequestGate {
  let gate = partGates.get(part);
  if (!gate) { gate = new RequestGate(2, () => Date.now(), PART_COOLDOWN_MS); partGates.set(part, gate); }
  return gate;
}
/** Only a missing RPC/signature permits table fallback; timeouts do not. */
export const missingRpc = (e: { code?: string }) => e.code === 'PGRST202' || e.code === '42883';
/** Invalidates async completions on session replacement/logout/unmount. */
export class SessionEpoch {
  private epoch = 0;
  next() { return ++this.epoch; }
  current(epoch: number) { return this.epoch === epoch; }
}
