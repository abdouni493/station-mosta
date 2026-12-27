/**
 * ─── Période d'un rapport : la même barre sur tous les écrans de rapports ──────
 * L'écran s'ouvre VIDE, sur les dernières 24 heures. Rien n'est téléchargé ni
 * calculé avant « Générer le rapport » ; modifier une date ensuite ne relance
 * rien non plus — le rapport affiché reste celui de la période générée.
 */
import React, { useCallback, useRef, useState } from 'react';
import { AlertTriangle, Calendar, Clock, FileText, Loader2, RotateCcw } from 'lucide-react';
import { cn } from '../lib/utils';
import {
  ReportDraft, ReportRange, boundLabel, draftError, last24h, rangeOf,
} from '../lib/reportPeriod';

/** Issue du chargement des données d'un rapport. */
export interface ReportLoad {
  /** Les données sont là : le rapport peut être calculé. */
  ready: boolean;
  /** Ce qui a échoué — même `ready`, les données peuvent dater un peu. */
  error: string | null;
}

export interface ReportPeriodState {
  draft: ReportDraft;
  edit: (patch: Partial<ReportDraft>) => void;
  reset: () => void;
  /** Période du rapport affiché — `null` tant que rien n'a été généré. */
  applied: ReportRange | null;
  busy: boolean;
  error: string | null;
  generate: () => Promise<boolean>;
}

/** `load` ne va chercher les données qu'au clic — absent, elles sont déjà là. */
export function useReportPeriod(load?: () => Promise<ReportLoad>): ReportPeriodState {
  const [draft, setDraft] = useState<ReportDraft>(() => last24h());
  const [applied, setApplied] = useState<ReportRange | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Tant que rien n'est modifié, « 24 dernières heures » suit l'horloge. */
  const touched = useRef(false);

  const edit = useCallback((patch: Partial<ReportDraft>) => {
    touched.current = true;
    setError(null);
    setDraft((d: ReportDraft) => ({ ...d, ...patch }));
  }, []);
  const reset = useCallback(() => {
    touched.current = false;
    setError(null);
    setDraft(last24h());
  }, []);

  const generate = async (): Promise<boolean> => {
    if (busy) return false;
    const next = touched.current ? draft : last24h();
    const invalid = draftError(next);
    if (invalid) { setError(invalid); return false; }
    setDraft(next);
    setError(null);
    if (load) {
      setBusy(true);
      let res: ReportLoad;
      try { res = await load(); } catch { res = { ready: false, error: 'Chargement impossible — réessayez.' }; }
      setBusy(false);
      setError(res.error);
      if (!res.ready) return false;
    }
    setApplied(rangeOf(next));
    return true;
  };

  return { draft, edit, reset, applied, busy, error, generate };
}

/** `stacked` : champs l'un sous l'autre, pour une colonne étroite. */
export function ReportPeriodBar({ period, stacked = false }: { period: ReportPeriodState; stacked?: boolean }) {
  const { draft: d, edit, reset, applied, busy, error, generate } = period;
  const field = cn('input-field', !stacked && '!w-auto');
  return (
    <div className={cn('space-y-3', !stacked && 'card-glass p-4')}>
      <div className={cn(stacked ? 'space-y-3' : 'flex flex-wrap items-end gap-3')}>
        <div><label className="label-field">Date début</label>
          <input type="date" aria-label="Date début" value={d.from} onChange={e => edit({ from: e.target.value })} className={field} /></div>
        {d.useTime && <div><label className="label-field">Heure début</label>
          <input type="time" aria-label="Heure début" value={d.fromTime} onChange={e => edit({ fromTime: e.target.value })} className={field} /></div>}
        <div><label className="label-field">Date fin</label>
          <input type="date" aria-label="Date fin" value={d.to} onChange={e => edit({ to: e.target.value })} className={field} /></div>
        {d.useTime && <div><label className="label-field">Heure fin</label>
          <input type="time" aria-label="Heure fin" value={d.toTime} onChange={e => edit({ toTime: e.target.value })} className={field} /></div>}
        <button className={cn('btn-primary', stacked && 'w-full justify-center')} onClick={() => void generate()} disabled={busy}>
          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileText className="w-4 h-4" />}
          <span>{busy ? 'Chargement…' : 'Générer le rapport'}</span>
        </button>
        <button className={cn('btn-ghost', stacked && 'w-full justify-center')} onClick={reset} disabled={busy}>
          <RotateCcw className="w-4 h-4" /> <span>Dernières 24 h</span>
        </button>
        {applied && (
          <span className={cn('text-xs text-slate-400 flex items-center gap-1', !stacked && 'ml-auto')}>
            <Calendar className="w-3.5 h-3.5 shrink-0" />
            <span>Rapport affiché :</span> <span>{boundLabel(applied.from)} → {boundLabel(applied.to)}</span>
          </span>
        )}
      </div>
      {error && (
        <p role="alert" className="flex items-center gap-2 text-xs font-bold text-red-600">
          <AlertTriangle className="w-4 h-4 shrink-0" /> <span>{error}</span>
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <label className="inline-flex items-center gap-2 text-xs font-bold text-slate-500 cursor-pointer select-none">
          <input type="checkbox" checked={d.useTime} onChange={e => edit({ useTime: e.target.checked })}
            className="w-4 h-4 rounded border-slate-300 accent-[#003087]" />
          <Clock className="w-3.5 h-3.5" /> <span>Préciser l'heure et la minute</span>
        </label>
        <span className="text-[11px] text-slate-400">
          {d.useTime
            ? "Les pièces saisies avec une date seule (dépenses, achats, salaires…) sont rattachées au début de leur jour : pour les voir toutes, décochez l'heure."
            : 'Sans heure, la période couvre les journées entières, de 00:00 au dernier instant du jour de fin.'}
        </span>
      </div>
    </div>
  );
}

/** Ce qui tient lieu de rapport tant que rien n'est généré, ou pendant la lecture. */
export function ReportPlaceholder({ busy = false }: { busy?: boolean }) {
  return (
    <div role="status" className="min-h-[320px] flex flex-col items-center justify-center gap-4 rounded-3xl border-2 border-dashed border-slate-200 p-8 text-center">
      {busy
        ? <Loader2 className="w-12 h-12 text-[#003087] animate-spin" />
        : <FileText className="w-12 h-12 text-slate-300" />}
      <p className="text-sm font-bold text-slate-500 max-w-md">
        {busy ? 'Chargement des données du rapport…' : 'Choisissez la période puis cliquez sur « Générer le rapport ».'}
      </p>
    </div>
  );
}

const UI_ONLY_KEYS = new Set(['toasts', 'hydration', 'isLoading', 'isSyncing']);

/**
 * L'état de l'application, sans ce qui n'est que de l'affichage. Une simple
 * notification remplace l'objet d'état : passé tel quel aux calculs, il faisait
 * refaire TOUT le rapport à chaque message affiché puis refermé.
 */
export function useReportSource<T extends object>(app: T): T {
  const ref = useRef<T>(app) as { current: T };
  const prev = ref.current as Record<string, unknown>;
  const next = app as Record<string, unknown>;
  if (prev !== next) {
    const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
    if ([...keys].some(k => !UI_ONLY_KEYS.has(k) && prev[k] !== next[k])) ref.current = app;
  }
  return ref.current;
}
