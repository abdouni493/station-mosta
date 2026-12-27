/**
 * ─── La période d'un rapport : saisie, puis appliquée au clic ──────────────────
 * Tous les écrans de rapports (Cafétéria, Lavage, Carburant, Fiche journalière,
 * Rapports généraux) partagent ces règles :
 *   • la période proposée est celle des DERNIÈRES 24 HEURES, à la minute ;
 *   • rien n'est calculé tant que l'utilisateur n'a pas cliqué « Générer ».
 *
 * Les bornes ont la forme attendue par `within` (voir `period.ts`) :
 * `AAAA-MM-JJ` (journée entière) ou `AAAA-MM-JJTHH:MM` (heure locale).
 * ──────────────────────────────────────────────────────────────────────────────
 */
import { periodStart, periodEnd } from './period';

export interface ReportDraft {
  from: string;
  to: string;
  useTime: boolean;
  fromTime: string;
  toTime: string;
}

export interface ReportRange { from: string; to: string }

const pad = (n: number) => String(n).padStart(2, '0');
const dayOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const timeOf = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** Les dernières 24 heures, en heure LOCALE. */
export function last24h(now: Date = new Date()): ReportDraft {
  const start = new Date(now.getTime() - 86_400_000);
  return { from: dayOf(start), fromTime: timeOf(start), to: dayOf(now), toTime: timeOf(now), useTime: true };
}

/** Les bornes telles que les moteurs de calcul les lisent. */
export const rangeOf = (d: ReportDraft): ReportRange => (d.useTime
  ? { from: `${d.from}T${d.fromTime || '00:00'}`, to: `${d.to}T${d.toTime || '23:59'}` }
  : { from: d.from, to: d.to });

/** Pourquoi cette saisie ne peut pas donner de rapport — `null` si elle est bonne. */
export function draftError(d: ReportDraft): string | null {
  if (!d.from || !d.to) return 'Choisissez une date de début et une date de fin.';
  const r = rangeOf(d);
  if (!(periodStart(r.from) <= periodEnd(r.to))) return 'Le début de la période doit précéder sa fin.';
  return null;
}

/** « 26/12/2026 14:30 » — l'heure seulement si la borne en porte une. */
export function boundLabel(bound: string): string {
  if (!bound) return '—';
  const [day, time] = bound.split('T');
  const [y, m, d] = day.split('-');
  if (!y || !m || !d) return bound;
  return `${d}/${m}/${y}${time ? ` ${time.slice(0, 5)}` : ''}`;
}

/** Une borne utilisable dans un nom de fichier (sans « : »). */
export const boundFileLabel = (bound: string): string => bound.replace('T', '_').replace(/:/g, 'h');
