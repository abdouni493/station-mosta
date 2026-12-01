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
  constructor(private limit = 3, private now = () => Date.now()) {}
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
        throw new Error('Backend cooling down; retry in 30 seconds');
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
        if (++this.failures >= 2 || probing) this.until = this.now() + 30_000;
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
/** Only a missing RPC/signature permits table fallback; timeouts do not. */
export const missingRpc = (e: { code?: string }) => e.code === 'PGRST202' || e.code === '42883';
/** Invalidates async completions on session replacement/logout/unmount. */
export class SessionEpoch {
  private epoch = 0;
  next() { return ++this.epoch; }
  current(epoch: number) { return this.epoch === epoch; }
}
