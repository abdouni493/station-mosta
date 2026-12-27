/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { Suspense, useEffect, useLayoutEffect, useState } from "react";
import { BrowserRouter as Router, Routes, Route, Navigate, useNavigate, useLocation } from "react-router-dom";
import { markNavStart, markNavReady } from "./lib/perf";
import { useTranslation } from "react-i18next";
import Layout from "./components/Layout";
import { AppProvider, useAppState, useAppDispatch, useHydrationSummary, UserPermissions } from "./store/AppContext";
import { ToastContainer } from "./components/Toast";
import { useAuth, type AuthPhase } from "./hooks/useAuth";
import { db, supabase, BUCKETS, getPublicUrl, getMyModuleWorker } from "./lib/supabase";
import { installAutoTranslate, sweep } from "./lib/autoTranslate";
import Login from "./pages/Login";
import { FeedbackProvider } from "./store/FeedbackContext";

// ─── Business modules (Cafétéria / Lavage & Vidange) ───────────────────────
import { BizProvider } from "./store/BizContext";
import { BizModuleGate, BizLoadingBadge } from "./components/BizModuleGate";
import { MODULES, ModuleKey } from "./lib/bizConfig";


// ─── Écrans chargés à la demande ──────────────────────────────────────────────
/**
 * Chaque écran est un fichier séparé, téléchargé la première fois qu'on
 * l'ouvre. Tous les écrans partaient dans un seul fichier de près de 3 Mo, que
 * le téléphone devait télécharger ET analyser avant d'afficher quoi que ce soit.
 *
 * Après une mise en ligne, un onglet resté ouvert réclame l'ANCIEN fichier d'un
 * écran, qui n'existe plus : on recharge alors la page une fois, pour prendre la
 * nouvelle version, au lieu d'afficher un écran blanc.
 */
function lazyPage<T extends React.ComponentType<any>>(load: () => Promise<{ default: T }>) {
  return React.lazy(() => load().then(
    mod => { try { sessionStorage.removeItem('chunk-reload'); } catch { /* ignore */ } return mod; },
    err => {
      let reloaded = false;
      try { reloaded = sessionStorage.getItem('chunk-reload') === '1'; sessionStorage.setItem('chunk-reload', '1'); } catch { /* ignore */ }
      if (!reloaded) { window.location.reload(); return new Promise<{ default: T }>(() => {}); }
      throw err;
    },
  ));
}

/** Ce qui s'affiche le temps qu'un écran arrive. */
const PageFallback = () => (
  <div className="flex items-center justify-center py-24">
    <div className="w-10 h-10 border-4 border-blue-100 border-t-[#003087] rounded-full animate-spin" />
  </div>
);

const Dashboard = lazyPage(() => import("./pages/Dashboard"));
const Tanks = lazyPage(() => import("./pages/Tanks"));
const Pumps = lazyPage(() => import("./pages/Pumps"));
const Pompistes = lazyPage(() => import("./pages/Pompistes"));
const Brigades = lazyPage(() => import("./pages/Brigades"));
const Suppliers = lazyPage(() => import("./pages/Suppliers"));
const FuelPurchases = lazyPage(() => import("./pages/FuelPurchases"));
const Clients = lazyPage(() => import("./pages/Clients"));
const DailyReport = lazyPage(() => import("./pages/DailyReport"));
const Expenses = lazyPage(() => import("./pages/Expenses"));
const Permissions = lazyPage(() => import("./pages/Permissions"));
const Inventory = lazyPage(() => import("./pages/Inventory"));
const Statistics = lazyPage(() => import("./pages/Statistics"));
const Reports = lazyPage(() => import("./pages/Reports"));
const Settings = lazyPage(() => import("./pages/Settings"));
const Gerants = lazyPage(() => import("./pages/Gerants"));
const MagasinWorkers = lazyPage(() => import("./pages/MagasinWorkers"));
const MyBrigade = lazyPage(() => import("./pages/MyBrigade"));
const MyPayments = lazyPage(() => import("./pages/MyPayments"));
const MySettings = lazyPage(() => import("./pages/MySettings"));
const CaisseGenerale = lazyPage(() => import("./pages/CaisseGenerale"));
const BankAccounts = lazyPage(() => import("./pages/BankAccounts"));
const Feedbacks = lazyPage(() => import("./pages/Feedbacks"));
const ClientFeedback = lazyPage(() => import("./pages/ClientFeedback"));
const ModuleStock = lazyPage(() => import("./pages/modules/ModuleStock"));
const ModuleInventaire = lazyPage(() => import("./pages/modules/ModuleInventaire"));
const ModulePurchases = lazyPage(() => import("./pages/modules/ModulePurchases"));
const ModuleProduction = lazyPage(() => import("./pages/modules/ModuleProduction"));
const ModuleComptoir = lazyPage(() => import("./pages/modules/ModuleComptoir"));
const ModulePOS = lazyPage(() => import("./pages/modules/ModulePOS"));
const ModuleSales = lazyPage(() => import("./pages/modules/ModuleSales"));
const ModuleClients = lazyPage(() => import("./pages/modules/ModuleClients"));
const ModuleMessages = lazyPage(() => import("./pages/modules/ModuleMessages"));
const ModuleSuppliers = lazyPage(() => import("./pages/modules/ModuleSuppliers"));
const ModuleWorkers = lazyPage(() => import("./pages/modules/ModuleWorkers"));
const ModuleExpenses = lazyPage(() => import("./pages/modules/ModuleExpenses"));
const ModuleCaisse = lazyPage(() => import("./pages/modules/ModuleCaisse"));
const ModuleReports = lazyPage(() => import("./pages/modules/ModuleReports"));
const ModuleReparations = lazyPage(() => import("./pages/modules/ModuleReparations"));
const ModuleEncaissements = lazyPage(() => import("./pages/modules/ModuleEncaissements"));
const ModuleFeedbacks = lazyPage(() => import("./pages/modules/ModuleFeedbacks"));
const GeneralReports = lazyPage(() => import("./pages/GeneralReports"));

// Builds the route list for one business module based on its capabilities.
// `iface` is the permission interface id (see MODULE_INTERFACES) used to gate
// the route for employees of that part.
interface ModuleRoute { path: string; iface: string; moduleKey: ModuleKey; element: React.ReactElement }

function buildModuleRoutes(key: ModuleKey): ModuleRoute[] {
  const cfg = MODULES[key];
  const b = cfg.base;
  const routes: ModuleRoute[] = [];
  const add = (sub: string, element: React.ReactElement) =>
    routes.push({ path: `${b}/${sub}`, iface: sub, moduleKey: key, element });

  if (cfg.isService) {
    add('reparations', <ModuleReparations moduleKey={key} />);
    add('encaissements', <ModuleEncaissements moduleKey={key} />);
    // Point de vente + Ventes moved here when the Magasin part was removed.
    add('pos', <ModulePOS moduleKey={key} />);
    add('sales', <ModuleSales moduleKey={key} />);
    add('stock', <ModuleStock moduleKey={key} />);
    add('inventaire', <ModuleInventaire moduleKey={key} />);
    add('purchases', <ModulePurchases moduleKey={key} />);
    add('clients', <ModuleClients moduleKey={key} />);
    // Les rappels de passage et les envois WhatsApp n'ont de sens que pour une
    // partie de service : une cafétéria ne rappelle personne pour un lavage.
    add('messages', <ModuleMessages moduleKey={key} />);
    add('suppliers', <ModuleSuppliers moduleKey={key} />);
    add('workers', <ModuleWorkers moduleKey={key} />);
    add('expenses', <ModuleExpenses moduleKey={key} />);
    add('caisse', <ModuleCaisse moduleKey={key} />);
    add('reports', <ModuleReports key={key} moduleKey={key} />);
    add('feedbacks', <ModuleFeedbacks moduleKey={key} />);
  } else {
    add('stock', <ModuleStock moduleKey={key} />);
    add('inventaire', <ModuleInventaire moduleKey={key} />);
    add('purchases', <ModulePurchases moduleKey={key} />);
    if (cfg.hasProduction) {
      add('production', <ModuleProduction moduleKey={key} />);
      add('comptoir', <ModuleComptoir moduleKey={key} />);
    }
    add('pos', <ModulePOS moduleKey={key} />);
    add('sales', <ModuleSales moduleKey={key} />);
    add('clients', <ModuleClients moduleKey={key} />);
    add('suppliers', <ModuleSuppliers moduleKey={key} />);
    add('workers', <ModuleWorkers moduleKey={key} />);
    add('expenses', <ModuleExpenses moduleKey={key} />);
    add('caisse', <ModuleCaisse moduleKey={key} />);
    add('reports', <ModuleReports key={key} moduleKey={key} />);
    add('feedbacks', <ModuleFeedbacks moduleKey={key} />);
  }
  return routes;
}

const MODULE_ROUTES = (Object.keys(MODULES) as ModuleKey[]).flatMap(buildModuleRoutes);

// ─── Route to Module Mapping ───────────────────────────────────────────────────
/**
 * Maps route paths to permission module IDs for route-level access control.
 * Checked before rendering the component to ensure user has "voir" (view) permission.
 */
const ROUTE_TO_MODULE: Record<string, string> = {
  "/brigades":         "Brigades",
  "/tanks":            "Cuves",
  "/pumps":            "Pompes",
  "/fuel-purchases":   "Achats Carburant",
  "/inventory":        "Inventaires",
  "/clients":          "Clients",
  "/suppliers":        "Fournisseurs",
  "/pompistes":        "Pompistes",
  "/gerants":          "Gérants",
  "/magasin-workers":  "Employés Magasin",
  "/roles-permissions": "Paramètres",
  "/expenses":         "Dépenses",
  "/daily-report":     "Fiche Journalière",
  "/statistics":       "Statistiques",
  "/reports":          "Rapports",
  "/caisse-generale":  "Caisse Générale",
  "/bank-accounts":    "Comptes Bancaires",
  "/feedbacks":        "Retours Clients",
};

// ─── ProtectedRoute Component ─────────────────────────────────────────────────
/**
 * Wraps a route component to check if the current user has permission to view it.
 * For admin users, all routes are allowed. For workers, checks the permission
 * module mapped to this route and requires the "voir" (view) flag.
 * 
 * If permission is denied, redirects to /dashboard with a toast notification.
 */
interface ProtectedRouteProps {
  element: React.ReactElement;
  moduleId?: string; // Optional override; otherwise auto-maps from current path
}

function ProtectedRoute({ element, moduleId }: ProtectedRouteProps): React.ReactElement {
  const location = useLocation();
  const navigate = useNavigate();
  const state = useAppState();
  const dispatch = useAppDispatch();

  const resolvedModuleId = moduleId || ROUTE_TO_MODULE[location.pathname];

  // Admin always has access
  if (state.currentUserRole === 'admin') {
    return element;
  }

  // Still hydrating — don't redirect yet
  if (state.isLoading) {
    return <></>;
  }

  if (resolvedModuleId) {
    const perms = state.currentUserPermissions;

    // Permissions not resolved yet — wait, do not leak access
    if (!perms) return <></>;

    if (perms[resolvedModuleId]?.voir) {
      return element;
    }

    // Permission denied — redirect
    dispatch({
      type: 'ADD_TOAST',
      payload: {
        type: 'error',
        title: 'Accès refusé',
        message: `Vous n'avez pas accès au module "${resolvedModuleId}".`,
        duration: 3,
      },
    });
    navigate('/dashboard', { replace: true });
    return <Navigate to="/dashboard" replace />;
  }

  return element;
}

// ─── Admin-only route ─────────────────────────────────────────────────────────
/** Cross-activity screens (e.g. Rapports Généraux) stay reserved to admins. */
function AdminOnlyRoute({ element }: { element: React.ReactElement }): React.ReactElement {
  const { currentUserRole } = useAppState();
  if (currentUserRole === 'module_worker') return <Navigate to="/dashboard" replace />;
  return element;
}

// ─── Business-part route guard ────────────────────────────────────────────────
/**
 * Gates a Restaurant / Cafétéria / Lavage / Magasin page. Employees of a part
 * only reach an interface they were granted "voir" on, and never a page of
 * another part. Everyone else (admin) passes through.
 */
function ModuleRouteGuard({
  moduleKey, iface, element,
}: { moduleKey: string; iface: string; element: React.ReactElement }): React.ReactElement {
  const navigate = useNavigate();
  const { currentUserRole, currentModuleWorker } = useAppState();
  const dispatch = useAppDispatch();

  const allowed =
    currentUserRole !== 'module_worker' ||
    (!!currentModuleWorker &&
      currentModuleWorker.moduleKey === moduleKey &&
      !!currentModuleWorker.permissions?.[`${iface}.voir`]);

  // Session not resolved yet — hold instead of leaking or bouncing.
  const pending = currentUserRole === 'module_worker' && !currentModuleWorker;

  useEffect(() => {
    if (pending || allowed) return;
    dispatch({
      type: 'ADD_TOAST',
      payload: { type: 'error', title: 'Accès refusé', message: "Vous n'avez pas accès à cette interface.", duration: 3 },
    });
    navigate('/dashboard', { replace: true });
  }, [pending, allowed, dispatch, navigate]);

  if (pending) return <></>;
  if (!allowed) return <Navigate to="/dashboard" replace />;
  // Un rapport s'ouvre vide : il lit sa partie lui-même, au clic sur « Générer ».
  if (iface === 'reports') return element;
  // La partie s'affiche quand elle est lue — jamais vide « en attendant ».
  return <BizModuleGate moduleKey={moduleKey as ModuleKey}>{element}</BizModuleGate>;
}

// ─── Loading screen ───────────────────────────────────────────────────────────
/**
 * Écran de chargement — il ne tourne plus jamais en silence.
 *
 * Un rouet muet est indiscernable d'une application morte : au bout de quelques
 * secondes l'utilisateur recharge, ce qui REMET À ZÉRO les délais de `useAuth` et
 * l'empêche justement d'aboutir. D'où ces trois choses : dire ce qu'on attend,
 * signaler que le lien est lent, et offrir une porte de sortie manuelle plutôt
 * que de laisser le rechargement être la seule action possible.
 */
const AppLoader = ({ phase, onSkip }: { phase?: AuthPhase; onSkip?: () => void }) => {
  const [waited, setWaited] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setWaited(w => w + 1), 1000);
    return () => clearInterval(t);
  }, []);

  const step =
    phase === 'session' ? "Vérification de la session…" :
    phase === 'role'    ? "Vérification des autorisations…" :
    "Chargement de altech station...";

  return (
    <div className="flex items-center justify-center min-h-screen px-6"
      style={{ background: "linear-gradient(135deg, #001233 0%, #003087 100%)" }}>
      <div className="flex flex-col items-center gap-5 text-center">
        <div className="w-16 h-16 rounded-2xl flex items-center justify-center"
          style={{ background: "linear-gradient(135deg, #FFB800, #e6a000)", boxShadow: "0 8px 24px rgba(255,184,0,0.4)" }}>
          <span className="text-2xl">⛽</span>
        </div>
        <div className="w-10 h-10 border-4 border-white/20 border-t-[#FFB800] rounded-full animate-spin" />
        <p className="text-white/60 font-semibold text-sm">{step}</p>

        {waited >= 4 && (
          <p className="text-white/40 text-xs max-w-xs leading-relaxed">
            La connexion au serveur est lente ({waited}s). L'application entrera toute seule —
            <span className="text-yellow-400/70"> inutile de recharger</span>, un rechargement
            fait repartir l'attente de zéro.
          </p>
        )}

        {waited >= 6 && onSkip && (
          <button
            onClick={onSkip}
            className="mt-1 px-5 py-2.5 rounded-xl text-[11px] font-black uppercase tracking-[0.2em] text-blue-900 transition-all hover:scale-[1.03]"
            style={{ background: "linear-gradient(135deg, #FFB800, #e6a000)", boxShadow: "0 4px 20px rgba(255,184,0,0.35)" }}
          >
            Entrer maintenant
          </button>
        )}
      </div>
    </div>
  );
};

// ─── DB loading overlay (shown while Supabase hydrates) ──────────────────────
const DbLoader = () => (
  <div className="fixed inset-0 z-50 flex items-center justify-center bg-white/80 backdrop-blur-sm">
    <div className="flex flex-col items-center gap-4 p-8 bg-white rounded-3xl shadow-2xl">
      <div className="w-12 h-12 border-4 border-blue-100 border-t-[#003087] rounded-full animate-spin" />
      <p className="text-slate-600 font-semibold text-sm">Chargement des données...</p>
      <p className="text-slate-400 text-xs">Connexion à la base de données Supabase</p>
    </div>
  </div>
);

// ─── Bannière d'erreur de chargement, PAR table (non bloquante) ───────────────
/**
 * Remplace le message générique « Certaines données peuvent être manquantes »
 * par la liste EXACTE des tables dont la lecture a échoué, pour que l'utilisateur
 * sache quels écrans sont incomplets — et propose de réessayer. Une lecture en
 * échec n'est jamais présentée comme une liste vide réussie.
 */
const HydrationErrorBanner = () => {
  const { failed, startupError } = useHydrationSummary();
  const [dismissed, setDismissed] = useState(false);
  const [retryAt, setRetryAt] = useState(0);
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);

  if (dismissed) return null;
  if (!startupError && failed.length === 0) return null;

  const names = failed.map(f => f.label);
  const shown = names.slice(0, 4);
  const extra = names.length - shown.length;

  return (
    <div
      role="alert"
      className="fixed bottom-4 inset-x-0 z-50 flex justify-center px-4 pointer-events-none"
    >
      <div className="pointer-events-auto flex items-start gap-3 max-w-lg w-full px-4 py-3 rounded-2xl bg-white shadow-xl border border-red-200">
        <span className="mt-0.5 text-lg" aria-hidden>⚠️</span>
        <div className="flex-1 min-w-0 text-[13px] leading-snug">
          <p className="font-bold text-red-700">
            {startupError
              ? "Le chargement initial a échoué."
              : "Certaines données n'ont pas pu être lues :"}
          </p>
          {!startupError && (
            <p className="text-slate-600 mt-0.5 break-words">
              {shown.join(', ')}{extra > 0 ? ` +${extra}` : ''}.
              <span className="text-slate-500"> Ces écrans peuvent être incomplets.</span>
            </p>
          )}
        </div>
        <div className="flex flex-col gap-1.5 flex-shrink-0">
          <button
            disabled={now < retryAt}
            onClick={() => { setRetryAt(Date.now() + 30_000); window.dispatchEvent(new Event('station:retry-hydration')); }}
            className="px-3 py-1.5 rounded-lg text-[11px] font-black uppercase tracking-wider text-white bg-[#003087] hover:bg-[#002470] transition-colors"
          >
            {now < retryAt ? 'Patientez…' : 'Réessayer'}
          </button>
          <button
            onClick={() => setDismissed(true)}
            className="px-3 py-1 rounded-lg text-[11px] font-semibold text-slate-500 hover:text-slate-700"
          >
            Ignorer
          </button>
        </div>
      </div>
    </div>
  );
};

// ─── Historique en cours de chargement (non bloquant) ─────────────────────────
// L'application est utilisable ; seul l'historique arrive encore.
const SyncBadge = () => (
  <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 flex items-center gap-2 px-3.5 py-2 rounded-full bg-white/95 shadow-lg border border-slate-200 text-[11px] font-semibold text-slate-500 pointer-events-none">
    <div className="w-3.5 h-3.5 border-2 border-blue-100 border-t-[#003087] rounded-full animate-spin" />
    Synchronisation de l'historique…
  </div>
);

export default function App() {
  const { i18n } = useTranslation();

  useEffect(() => {
    document.documentElement.dir  = i18n.dir();
    document.documentElement.lang = i18n.language;
  }, [i18n.language]);

  // Runtime FR→AR translation for the hard-coded French page bodies.
  useEffect(() => { installAutoTranslate(); }, []);
  // Re-sweep after each auth/render phase so newly mounted screens translate too.
  useEffect(() => { if (i18n.language === 'ar') sweep(); });

  // Le routeur est monté AVANT toute vérification de session : `/client` est la
  // page publique où un client dépose son avis, elle doit s'ouvrir sans compte
  // et sans attendre la résolution de la session. Tout le reste de
  // l'application passe par `<AuthGate>`, qui n'a pas bougé.
  return (
    <Router>
      <Routes>
        <Route path="/client" element={<Suspense fallback={<PageFallback />}><ClientFeedback /></Suspense>} />
        <Route path="*"       element={<AuthGate />} />
      </Routes>
    </Router>
  );
}

// ─── Everything behind the login ──────────────────────────────────────────────
function AuthGate() {
  const auth = useAuth();

  // While checking session
  if (auth.isLoading) return <AppLoader phase={auth.phase} onSkip={auth.releaseNow} />;

  // The `key` ties the store's lifetime to the signed-in user. Both branches
  // below render an <AppProvider> at the same position, so without it React
  // reuses the same instance across login/logout and the previous session's
  // data stays in memory for the next person to sign in on this machine.

  // Not authenticated — show login
  if (!auth.isAuthenticated) {
    return (
      <AppProvider key="anon">
        <Login
          onLogin={(role, userId) => auth.setManualAuth(role, userId)}
        />
      </AppProvider>
    );
  }

  // Authenticated — load app with Supabase-connected state
  return (
    <AppProvider key={auth.userId ?? 'session'}>
      {/* Le rôle dit quelles parties ce poste lit : un employé de la Cafétéria
          ne télécharge jamais le Lavage, un pompiste ne lit rien d'avance. */}
      <BizProvider userRole={auth.userRole}>
        {/* Les retours clients sont chargés une seule fois pour toute
            l'application : la barre latérale en tire ses alertes, les trois
            écrans « Retours clients » y lisent leur liste. */}
        <FeedbackProvider>
          <AppContent
            userRole={auth.userRole}
            userId={auth.userId}
            onLogout={auth.logout}
          />
        </FeedbackProvider>
      </BizProvider>
    </AppProvider>
  );
}

// ─── Inner app (needs AppProvider) ───────────────────────────────────────────
function AppContent({
  userRole,
  userId,
  onLogout,
}: {
  userRole: string;
  userId?: string;
  onLogout: () => void;
}) {
  const { toasts, isLoading, isSyncing } = useAppState();
  const dispatch = useAppDispatch();
  // La bannière d'échec et le badge de synchronisation occupent la même place :
  // quand une lecture a échoué, c'est la bannière (avec « Réessayer ») qui parle.
  const { failed: hydrationFailed, startupError } = useHydrationSummary();
  const hydrationIssue = startupError || hydrationFailed.length > 0;

  // Set current user in global state and load profile (name + avatar)
  useEffect(() => {
    // For workers we avoid setting the app `currentUserId` to the auth UID
    // while the worker row is being resolved — otherwise the UI will try
    // to lookup a worker by the auth ID and incorrectly grant access.
    dispatch({
      type: 'SET_CURRENT_USER',
      payload: { role: userRole as any, id: userRole === 'admin' ? userId : undefined },
    });

    if (!userId) return;

    // Load profile asynchronously so the avatar shows immediately after login
    (async () => {
      try {
        if (userRole === 'admin') {
          const profile = await db.getAdminProfile(userId);
          if (profile) {
            const avatarUrl = profile.avatar_url
              ? (profile.avatar_url.startsWith('http')
                  ? profile.avatar_url
                  : getPublicUrl(BUCKETS.STATION_LOGOS, profile.avatar_url))
              : undefined;
            dispatch({
              type: 'SET_CURRENT_USER',
              payload: { role: userRole as any, id: userId, name: profile.name, avatarUrl },
            });
          }
        } else if (userRole === 'module_worker') {
          // Employee of a business part (Restaurant / Cafétéria / Lavage /
          // Magasin): their identity, part and grants live in module_workers.
          const mw = await getMyModuleWorker();
          if (mw) {
            dispatch({
              type: 'SET_CURRENT_USER',
              payload: {
                role: 'module_worker',
                id: mw.id,
                name: mw.name,
                permissions: {},
                moduleWorker: {
                  id: mw.id,
                  moduleKey: mw.module_key,
                  name: mw.name,
                  roleName: mw.role_name ?? undefined,
                  permissions: (mw.permissions || {}) as Record<string, boolean>,
                },
              },
            });
          }
        } else {
          // Worker: resolve via RPC
          const { data: workerRow } = await supabase.rpc('get_my_worker');
          if (workerRow) {
              const w = workerRow as Record<string, any>;
              const rawPhotoUrl = (w.photo_url ?? w.photo) as string | undefined;
              const avatarUrl = rawPhotoUrl
                ? (rawPhotoUrl.startsWith('http')
                    ? rawPhotoUrl
                    : getPublicUrl(BUCKETS.WORKER_PHOTOS, rawPhotoUrl))
                : undefined;
              // Use the worker's application ID (row.id), not the Supabase auth UID
              // so subsequent lookups (permissions, connectedUser) succeed.
              const savedPerms = w.permissions as UserPermissions | null | undefined;
              const hasRealPermissions = savedPerms && Object.keys(savedPerms).length > 0;
              // No automatic default: a worker whose permissions were never
              // programmed gets NOTHING (only the always-on dashboard). Access is
              // granted exclusively by what the admin saved.
              const resolvedPermissions: UserPermissions = hasRealPermissions ? savedPerms! : {};
              dispatch({
                type: 'SET_CURRENT_USER',
                payload: { role: userRole as any, id: w.id as string, name: w.name as string, avatarUrl, permissions: resolvedPermissions },
              });
            }
        }
      } catch {
        // Profile load is best-effort; silently ignore failures
      }
    })();
  }, [userRole, userId, dispatch]);

  return (
    <>
      {/* Show DB loading overlay while Supabase hydrates */}
      {isLoading && <DbLoader />}
      {!isLoading && isSyncing && !hydrationIssue && <SyncBadge />}
      {/* Erreurs de lecture par table — identifie précisément ce qui a échoué. */}
      {!isLoading && <HydrationErrorBanner />}
      {/* Pages à cheval sur les deux parties : leurs chiffres arrivent. */}
      {!isLoading && <BizLoadingBadge />}

      <ToastContainer
        toasts={toasts}
        onClose={(id) => dispatch({ type: 'REMOVE_TOAST', payload: id })}
      />

      {/* Le <Router> est monté par <App> (au-dessus de la page publique). */}
      <AppRoutes onLogout={onLogout} />
    </>
  );
}

// ─── Navigation timing (diagnostic) ───────────────────────────────────────────
/**
 * Mesure le temps entre un changement d'écran et son premier rendu utilisable.
 * Rendu DANS la frontière `<Suspense>` : quand l'écran demandé n'est pas encore
 * téléchargé, React suspend ce marqueur avec lui et ne le valide qu'au moment où
 * l'écran est prêt — c'est donc l'instant exact du premier rendu. Inerte tant que
 * le diagnostic est désactivé (voir lib/perf.ts).
 */
function RouteReadyMarker({ route }: { route: string }): null {
  useLayoutEffect(() => { markNavReady(route); }, [route]);
  return null;
}

// ─── Routes component (inside Router context so useNavigate works) ─────────────
function AppRoutes({ onLogout }: { onLogout: () => void }) {
  const navigate = useNavigate();
  const location = useLocation();

  // Départ du chronomètre au changement d'écran (le marqueur ci-dessous arrête
  // le chrono au premier rendu). Les deux sont inertes hors diagnostic.
  useLayoutEffect(() => { markNavStart(location.pathname); }, [location.pathname]);

  // Handle logout with redirect to login page
  const handleLogout = async () => {
    await onLogout();
    navigate('/login', { replace: true });
  };

  return (
    <Layout onLogout={handleLogout}>
      <Suspense fallback={<PageFallback />}>
      <RouteReadyMarker route={location.pathname} />
      <Routes>
        <Route path="/dashboard"        element={<Dashboard />} />

        <Route path="/brigades"         element={<ProtectedRoute element={<Brigades />} moduleId="Brigades" />} />

        {/* Fuel */}
        <Route path="/tanks"            element={<ProtectedRoute element={<Tanks />} moduleId="Cuves" />} />
        <Route path="/pumps"            element={<ProtectedRoute element={<Pumps />} moduleId="Pompes" />} />
        <Route path="/fuel-purchases"   element={<ProtectedRoute element={<FuelPurchases />} moduleId="Achats Carburant" />} />
        <Route path="/inventory"        element={<ProtectedRoute element={<Inventory />} moduleId="Inventaires" />} />

        {/* Clients / Suppliers */}
        <Route path="/clients"          element={<ProtectedRoute element={<Clients />} moduleId="Clients" />} />
        <Route path="/suppliers"        element={<ProtectedRoute element={<Suppliers />} moduleId="Fournisseurs" />} />

        {/* Personnel */}
        <Route path="/pompistes"        element={<ProtectedRoute element={<Pompistes />} moduleId="Pompistes" />} />
        <Route path="/gerants"          element={<ProtectedRoute element={<Gerants />} moduleId="Gérants" />} />
        <Route path="/magasin-workers"  element={<ProtectedRoute element={<MagasinWorkers />} moduleId="Employés Magasin" />} />
        <Route path="/roles-permissions" element={<ProtectedRoute element={<Permissions />} moduleId="Paramètres" />} />

        {/* Finances */}
        <Route path="/expenses"         element={<ProtectedRoute element={<Expenses />} moduleId="Dépenses" />} />
        <Route path="/daily-report"     element={<ProtectedRoute element={<DailyReport />} moduleId="Fiche Journalière" />} />

        {/* Finance — trésorerie */}
        <Route path="/caisse-generale"  element={<ProtectedRoute element={<CaisseGenerale />} moduleId="Caisse Générale" />} />
        <Route path="/bank-accounts"    element={<ProtectedRoute element={<BankAccounts />} moduleId="Comptes Bancaires" />} />

        {/* Retours clients — partie Carburant (page publique : /client) */}
        <Route path="/feedbacks"        element={<ProtectedRoute element={<Feedbacks />} moduleId="Retours Clients" />} />

        {/* Analytics */}
        <Route path="/statistics"       element={<ProtectedRoute element={<Statistics />} moduleId="Statistiques" />} />
        <Route path="/reports"          element={<ProtectedRoute element={<Reports />} moduleId="Rapports" />} />

        {/* Business modules (Cafétéria / Lavage & Vidange) */}
        {MODULE_ROUTES.map(r => React.createElement(Route, {
          key: r.path,
          path: r.path,
          element: <ModuleRouteGuard moduleKey={r.moduleKey} iface={r.iface} element={r.element} />,
        }))}
        <Route path="/general-reports"  element={<AdminOnlyRoute element={<GeneralReports />} />} />

        {/* Settings & personal */}
        <Route path="/settings"         element={<AdminOnlyRoute element={<Settings />} />} />
        <Route path="/my-brigade"       element={<MyBrigade />} />
        <Route path="/my-payments"      element={<MyPayments />} />
        <Route path="/my-settings"      element={<MySettings />} />

        {/* Default */}
        <Route path="*"                 element={<Navigate to="/dashboard" replace />} />
      </Routes>
      </Suspense>
    </Layout>
  );
}
