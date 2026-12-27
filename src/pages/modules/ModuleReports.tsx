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
import { flushSync } from 'react-dom';
import { BarChart3, FileText, Printer, LineChart, Tags } from 'lucide-react';
import { ModuleKey, MODULES } from '@/src/lib/bizConfig';
import { useBiz, useBizReportLoader } from '@/src/store/BizContext';
import { useAppState } from '@/src/store/AppContext';
import { PageHeader, Tabs } from '@/src/components/biz/Kit';
import { ReportPeriodBar, ReportPlaceholder, useReportPeriod } from '@/src/components/ReportPeriod';
import { computeModuleReport, PartReport } from '@/src/lib/bizReporting';
import { computeModuleAnalytics, Granularity, PartAnalytics } from '@/src/lib/bizAnalytics';
import ReportView from '@/src/components/biz/ReportView';
import AnalyticsView from '@/src/components/biz/AnalyticsView';
import ProductProfitView from '@/src/components/biz/ProductProfitView';
import { ModuleFiche, printFiche } from '@/src/components/biz/ReportFiche';

type Tab = 'rapport' | 'produits' | 'analyses';

export default function ModuleReports({ moduleKey }: { moduleKey: ModuleKey; key?: React.Key }) {
  const cfg = MODULES[moduleKey];
  const { state: st } = useBiz(moduleKey);
  const { loadForReport } = useBizReportLoader();
  const { settings, treasuryTransactions, expenses } = useAppState();
  const ficheRef = useRef<HTMLDivElement>(null);

  // Rien n'est lu ni calculé avant « Générer » — et seule CETTE partie est lue.
  const period = useReportPeriod(() => loadForReport([moduleKey]));
  const range = period.applied;
  const [tab, setTab] = useState<Tab>('rapport');
  /** Découpage du temps des graphiques — automatique tant qu'on n'y touche pas. */
  const [grain, setGrain] = useState<Granularity | undefined>(undefined);
  /** La fiche imprimable n'existe que le temps de l'impression. */
  const [printing, setPrinting] = useState(false);

  // Le grand livre entre dans le calcul : la caisse de la partie doit compter les
  // virements partis de son coffre, comme le fait l'écran Caisse Générale. Les
  // dépenses de la station imputées à cette partie sont ses charges — payées en
  // espèces, elles sortent de SA caisse.
  const needReport = tab === 'rapport' || printing;
  const report: PartReport | null = useMemo(
    () => (range && needReport
      ? computeModuleReport(st, moduleKey, range.from, range.to, treasuryTransactions, expenses)
      : null),
    [needReport, st, moduleKey, range, treasuryTransactions, expenses]);
  // Les analyses servent AUSSI l'onglet « Bénéfices par produit » : c'est la même
  // table de produits, donc le même gain — les deux écrans ne peuvent pas diverger.
  const needAnalytics = tab !== 'rapport';
  const analytics: PartAnalytics | null = useMemo(
    () => (range && needAnalytics
      ? computeModuleAnalytics(st, moduleKey, range.from, range.to, grain, expenses)
      : null),
    [needAnalytics, st, moduleKey, range, grain, expenses]);

  const print = () => {
    flushSync(() => setPrinting(true));
    printFiche(ficheRef.current);
    setPrinting(false);
  };

  return (
    <div className="space-y-6 animate-fade-in max-w-[1600px] mx-auto pb-16">
      <PageHeader icon={BarChart3} title="Rapports" subtitle={`${cfg.label} — bilan, bénéfices par produit & analyses`}
        actions={range && <button className="btn-primary" onClick={print}><Printer className="w-4 h-4" /> Imprimer la fiche</button>} />

      <ReportPeriodBar period={period} />

      <Tabs
        tabs={[
          { id: 'rapport', label: 'Rapport détaillé', icon: FileText },
          { id: 'produits', label: 'Bénéfices par produit', icon: Tags },
          { id: 'analyses', label: 'Analyses', icon: LineChart },
        ]}
        active={tab}
        onChange={id => setTab(id as Tab)}
      />

      {!range && <ReportPlaceholder busy={period.busy} />}
      {tab === 'rapport' && report && <ReportView report={report} />}
      {tab === 'produits' && analytics && <ProductProfitView analytics={analytics} />}
      {tab === 'analyses' && analytics && <AnalyticsView analytics={analytics} onGranularity={setGrain} />}

      {/* Off-screen printable fiche */}
      {printing && report && <ModuleFiche ref={ficheRef} report={report} settings={settings} />}
    </div>
  );
}
