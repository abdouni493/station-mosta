/**
 * ─── La fenêtre de temps d'un rapport, écrite une seule fois ────────────────────
 * `within` décidait autrefois de l'appartenance à une période dans
 * `bizReporting`, que presque tous les moteurs de calcul importent. Le carburant
 * ayant maintenant son propre moteur (`carburantSales`), lequel est lu PAR
 * `bizReporting`, garder la règle là-bas aurait noué les deux fichiers l'un à
 * l'autre. Elle vit donc ici : personne ne dépend de personne, et une seule
 * définition de « dans la période » traverse toute l'application.
 * ──────────────────────────────────────────────────────────────────────────────
 */

/**
 * Une date tombe-t-elle dans `[from, to]` ? Les bornes vides ne filtrent rien, et
 * `to` couvre la journée ENTIÈRE : un mouvement de 18 h le dernier jour de la
 * période en fait partie. Une borne peut aussi porter une HEURE
 * (`AAAA-MM-JJTHH:MM`) : la fenêtre se referme alors à la minute demandée.
 */
export const within = (dateStr: string, from: string, to: string): boolean => {
  if (!dateStr) return false;
  const d = new Date(dateStr).getTime();
  if (Number.isNaN(d)) return false;
  const lo = from ? periodStart(from) : NaN;
  const hi = to ? periodEnd(to) : NaN;
  return (!from || Number.isNaN(lo) || d >= lo) && (!to || Number.isNaN(hi) || d <= hi);
};

/** Une borne porte-t-elle une heure (`AAAA-MM-JJTHH:MM`) ? */
const hasClock = (s: string): boolean => /T\d{2}:\d{2}/.test(s);

/**
 * Premier instant d'une borne basse. Sans heure, c'est la date telle quelle —
 * la lecture d'origine, inchangée. Avec une heure, c'est cette minute précise.
 */
export const periodStart = (from: string): number => new Date(from).getTime();

/**
 * Dernier instant d'une borne haute. Sans heure, la journée ENTIÈRE est
 * couverte ; avec une heure, la minute choisie l'est jusqu'à sa dernière
 * seconde (18:30 inclut 18:30:59).
 */
export const periodEnd = (to: string): number => new Date(
  hasClock(to) ? (to.length === 16 ? `${to}:59.999` : to) : `${to}T23:59:59.999`,
).getTime();

/** Jours restants avant une date — `Infinity` quand il n'y en a pas. */
export const daysUntil = (dateStr?: string): number => {
  if (!dateStr) return Infinity;
  const t = new Date(dateStr).getTime();
  if (Number.isNaN(t)) return Infinity;
  return Math.ceil((t - Date.now()) / 86_400_000);
};
