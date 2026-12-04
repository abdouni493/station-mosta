/**
 * ─── Rapports d'une partie ─────────────────────────────────────────────────────
 * Trois lectures de la même période, au choix :
 *   • RAPPORT DÉTAILLÉ    — le bilan complet (ventes, achats, dettes, alertes…) ;
 *   • BÉNÉFICES PAR PRODUIT — ce que chaque produit a rapporté, avec recherche
 *     par nom ou par code-barres ;
 *   • ANALYSES            — les courbes de la période, produit par produit, plus
 *     ce qui se vend le mieux et ce qui ne se vend pas.
 * ──────────────────────────────────────────────────────────────────────────────
 */
import React, { useMemo, useRef, useState } from 'react';
import { BarChart3, FileText, Printer, Calendar, LineChart, Tags, Clock } from 'lucide-react';
import { ModuleKey, MODULES } from '@/src/lib/bizConfig';
import { useBiz } from '@/src/store/BizContext';
import { useAppState } from '@/src/store/AppContext';
import { PageHeader, Tabs, formatDate } from '@/src/components/biz/Kit';
import { computeModuleReport } from '@/src/lib/bizReporting';
import { computeModuleAnalytics, Granularity } from '@/src/lib/bizAnalytics';
import ReportView from '@/src/components/biz/ReportView';
import AnalyticsView from '@/src/components/biz/AnalyticsView';
import ProductProfitView from '@/src/components/biz/ProductProfitView';
import { ModuleFiche, printFiche } from '@/src/components/biz/ReportFiche';

type Tab = 'rapport' | 'produits' | 'analyses';

export default function ModuleReports({ moduleKey }: { moduleKey: ModuleKey }) {
  const cfg = MODULES[moduleKey];
  const biz = useBiz(moduleKey);
  const { settings, treasuryTransactions, expenses } = useAppState();
  const st = biz.state;
  const ficheRef = useRef<HTMLDivElement>(null);

  const firstDay = new Date(); firstDay.setDate(1);
  const [from, setFrom] = useState(firstDay.toISOString().split('T')[0]);
  const [to, setTo] = useState(new Date().toISOString().split('T')[0]);
  // L'heure est FACULTATIVE : tant qu'on ne l'active pas, la période garde son
  // ancien sens — du premier instant du jour de début à la fin du jour de fin.
  // Activée, elle resserre la fenêtre à la minute (ex. le service du soir
  // uniquement : 18:00 → 23:30).
  const [useTime, setUseTime] = useState(false);
  const [fromTime, setFromTime] = useState('00:00');
  const [toTime, setToTime] = useState('23:59');
  /** Borne telle que les moteurs de calcul l'attendent, heure comprise. */
  const bound = (day: string, time: string) =>
    (useTime && day && time ? `${day}T${time}` : day);
  const [range, setRange] = useState({ from: bound(from, fromTime), to: bound(to, toTime) });
  const [tab, setTab] = useState<Tab>('rapport');
  /** Découpage du temps des graphiques — automatique tant qu'on n'y touche pas. */
  const [grain, setGrain] = useState<Granularity | undefined>(undefined);

  // Le grand livre entre dans le calcul : la caisse de la partie doit compter les
  // virements partis de son coffre, comme le fait l'écran Caisse Générale. Les
  // dépenses de la station imputées à cette partie sont ses charges — payées en
  // espèces, elles sortent de SA caisse.
  const report = useMemo(
    () => computeModuleReport(st, moduleKey, range.from, range.to, treasuryTransactions, expenses),
    [st, moduleKey, range, treasuryTransactions, expenses]);
  // Les analyses servent AUSSI l'onglet « Bénéfices par produit » : c'est la même
  // table de produits, donc le même gain — les deux écrans ne peuvent pas diverger.
  const analytics = useMemo(
    () => computeModuleAnalytics(st, moduleKey, range.from, range.to, grain, expenses),
    [st, moduleKey, range, grain, expenses]);

  const generate = () => setRange({ from: bound(from, fromTime), to: bound(to, toTime) });

  /**
   * Ce que couvre la période RÉELLEMENT calculée — l'heure n'apparaît que
   * lorsqu'elle borne le rapport affiché, jamais pour une saisie en cours.
   */
  const stamp = (b: string) => {
    const [day, time] = b.split('T');
    return time ? `${formatDate(day)} ${time.slice(0, 5)}` : formatDate(day);
  };
  const rangeLabel = `${stamp(range.from)} → ${stamp(range.to)}`;

  return (
    <div className="space-y-6 animate-fade-in max-w-[1600px] mx-auto pb-16">
      <PageHeader icon={BarChart3} title="Rapports" subtitle={`${cfg.label} — bilan, bénéfices par produit & analyses`}
        actions={<button className="btn-primary" onClick={() => printFiche(ficheRef.current)}><Printer className="w-4 h-4" /> Imprimer la fiche</button>} />

      {/* Date range — avec, au choix, l'heure et la minute des deux bornes */}
      <div className="card-glass p-4 space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <div><label className="label-field">Date début</label><input type="date" value={from} onChange={e => setFrom(e.target.value)} className="input-field !w-auto" /></div>
          {useTime && (
            <div><label className="label-field">Heure début</label>
              <input type="time" value={fromTime} onChange={e => setFromTime(e.target.value)} className="input-field !w-auto" /></div>
          )}
          <div><label className="label-field">Date fin</label><input type="date" value={to} onChange={e => setTo(e.target.value)} className="input-field !w-auto" /></div>
          {useTime && (
            <div><label className="label-field">Heure fin</label>
              <input type="time" value={toTime} onChange={e => setToTime(e.target.value)} className="input-field !w-auto" /></div>
          )}
          <button className="btn-secondary" onClick={generate}><FileText className="w-4 h-4" /> Générer le rapport</button>
          <span className="ml-auto text-xs text-slate-400 flex items-center gap-1"><Calendar className="w-3.5 h-3.5" /> Période: {rangeLabel}</span>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label className="inline-flex items-center gap-2 text-xs font-bold text-slate-500 cursor-pointer select-none">
            {/* Activer ou retirer l'heure recalcule tout de suite : ce qui est
                affiché au-dessus et ce qui est compté en dessous ne peuvent pas
                se contredire le temps d'un clic. */}
            <input type="checkbox" checked={useTime} onChange={e => {
              const on = e.target.checked;
              setUseTime(on);
              setRange(on && from && to
                ? { from: `${from}T${fromTime}`, to: `${to}T${toTime}` }
                : { from, to });
            }} className="w-4 h-4 rounded border-slate-300 accent-[#003087]" />
            <Clock className="w-3.5 h-3.5" /> Préciser l'heure et la minute
          </label>
          <span className="text-[11px] text-slate-400">
            {useTime
              ? "La fenêtre va de l'heure de début à l'heure de fin incluses — régénérez après avoir changé une heure."
              : 'Sans heure, la période couvre les journées entières, de 00:00 au dernier instant du jour de fin.'}
          </span>
        </div>
      </div>

      <Tabs
        tabs={[
          { id: 'rapport', label: 'Rapport détaillé', icon: FileText },
          { id: 'produits', label: 'Bénéfices par produit', icon: Tags },
          { id: 'analyses', label: 'Analyses', icon: LineChart },
        ]}
        active={tab}
        onChange={id => setTab(id as Tab)}
      />

      {tab === 'rapport' && <ReportView report={report} />}
      {tab === 'produits' && <ProductProfitView analytics={analytics} />}
      {tab === 'analyses' && <AnalyticsView analytics={analytics} onGranularity={setGrain} />}

      {/* Off-screen printable fiche */}
      <ModuleFiche ref={ficheRef} report={report} settings={settings} />
    </div>
  );
}
