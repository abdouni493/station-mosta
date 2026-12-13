/**
 * ─── Attente de la première lecture d'une partie (Cafétéria / Lavage) ──────────
 *
 * Les parties ne sont plus gardées en entier dans le navigateur : un écran de
 * la Cafétéria attend donc la première lecture de SA partie — ~0,8 Mo, une
 * seconde ou deux — au lieu d'afficher un état vide. Un stock « à zéro » ou une
 * caisse sans produits qui ne sont qu'en chargement pousseraient quelqu'un à
 * recréer ce qui existe déjà.
 *
 * Un échec n'est jamais muet : le vrai motif s'affiche, un nouvel essai part
 * tout seul, et « Réessayer » le lance tout de suite.
 */
import React, { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { ModuleKey, MODULES } from '../lib/bizConfig';
import { focusModulesFor, useBizFocusStatus, useBizModuleStatus } from '../store/BizContext';

export function BizModuleGate({ moduleKey, children }: { moduleKey: ModuleKey; children: React.ReactElement }) {
  const status = useBizModuleStatus(moduleKey);
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    if (status.loaded) return;
    setSlow(false);
    const t = setTimeout(() => setSlow(true), 5_000);
    return () => clearTimeout(t);
  }, [status.loaded]);

  if (status.loaded) return children;

  const cfg = MODULES[moduleKey];
  const failed = !!status.error && !status.loading;

  return (
    <div className="flex items-center justify-center min-h-[60vh] px-6">
      <div
        role={failed ? 'alert' : 'status'}
        className="flex flex-col items-center gap-3 p-8 bg-white rounded-3xl shadow-xl border border-slate-100 max-w-sm w-full text-center"
      >
        <span className="text-3xl" aria-hidden>{cfg?.emoji ?? '⏳'}</span>
        {failed ? (
          <>
            <p className="font-bold text-red-700 text-sm">Chargement de « {cfg?.label ?? moduleKey} » impossible</p>
            <p className="text-slate-600 text-xs break-words">{status.error}</p>
            {!/nouvel essai/i.test(status.error ?? '') && (
              <p className="text-slate-400 text-[11px]">Nouvel essai automatique dans quelques secondes.</p>
            )}
            <button
              onClick={status.retry}
              className="mt-1 px-4 py-2 rounded-xl text-[11px] font-black uppercase tracking-wider text-white bg-[#003087] hover:bg-[#002470] transition-colors"
            >
              Réessayer maintenant
            </button>
          </>
        ) : (
          <>
            <div className="w-10 h-10 border-4 border-blue-100 border-t-[#003087] rounded-full animate-spin" />
            <p className="text-slate-600 font-semibold text-sm">Chargement de « {cfg?.label ?? moduleKey} »…</p>
            {slow && (
              <p className="text-slate-400 text-xs leading-relaxed">
                La connexion est lente — les données arrivent,
                <span className="text-slate-500"> inutile de recharger la page.</span>
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Pages qui affichent les deux parties (Dépenses, Caisse générale, Rapports
 * généraux) : elles restent utilisables pendant la lecture — un petit badge dit
 * simplement que les chiffres de la Cafétéria / du Lavage arrivent.
 */
export function BizLoadingBadge() {
  const { pathname } = useLocation();
  const { waiting, loading, error, retry } = useBizFocusStatus();
  if (!waiting.length) return null;
  // Écran d'UNE partie : c'est `BizModuleGate` qui parle, en plein écran.
  if (focusModulesFor(pathname).length === 1) return null;
  const names = waiting.map(m => MODULES[m]?.short ?? m).join(' / ');

  if (error && !loading) {
    return (
      <div role="alert" className="fixed bottom-4 right-4 z-50 flex items-center gap-2 max-w-xs px-3.5 py-2 rounded-2xl bg-white/95 shadow-lg border border-red-200 text-[11px] font-semibold text-red-700">
        <span className="flex-1 min-w-0 break-words">{names} : {error}</span>
        <button onClick={retry} className="flex-shrink-0 px-2 py-1 rounded-lg text-white bg-[#003087] hover:bg-[#002470] text-[10px] font-black uppercase tracking-wider">
          Réessayer
        </button>
      </div>
    );
  }

  return (
    <div role="status" className="fixed bottom-4 right-4 z-50 flex items-center gap-2 px-3.5 py-2 rounded-full bg-white/95 shadow-lg border border-slate-200 text-[11px] font-semibold text-slate-500 pointer-events-none">
      <div className="w-3.5 h-3.5 border-2 border-blue-100 border-t-[#003087] rounded-full animate-spin" />
      Chargement {names}…
    </div>
  );
}
