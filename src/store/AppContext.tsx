const PHASE1_KEYS = ['tanks', 'pumps', 'pump_nozzles', 'tracks', 'drivers', 'products', 'product_brands', 'pompistes', 'brigade_chefs', 'gerants', 'magasin_workers', 'clients', 'suppliers', 'chef_pompiste_assignments', 'permission_templates', 'station_settings'];
const PHASE2_KEYS = ['brigades', 'brigade_pompiste_assignments', 'bank_accounts', 'treasury_transactions', 'pompiste_decalage_history', 'tpe_transactions', 'brigade_decalage_alerts', 'brigade_accounting', 'brigade_accounting_justifications', 'fuel_sales', 'shop_sales', 'delivery_notes', 'purchases', 'expenses', 'inventories', 'daily_reports', 'worker_acomptes', 'worker_absences', 'worker_payment_records', 'delivery_note_payments', 'delivery_note_photos', 'delivery_note_items', 'purchase_items', 'purchase_payments', 'shop_sale_items', 'supplier_appointments', 'supplier_debt_payments', 'client_appointments', 'client_transactions', 'fuel_invoices', 'fuel_invoice_bls', 'fuel_receipts', 'fuel_receipt_invoices'];
import { missingRpc } from '../lib/requestGate';
import React, {
  createContext,
  useContext,
  useReducer,
  ReactNode,
  useEffect,
  useCallback,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ToastMessage, ToastType } from '../components/Toast';
import {
  type HydrationStatus, type HydrationSummary, type HydrationIssue,
  type ResourceStatus, type ResourceLoadState,
  hydrationLabel, summarizeHydration,
} from '../lib/hydrationSummary';
import {
  db, supabase, subscribeTable, uploadFile, uploadBase64, BUCKETS,
  onRealtimeHealthChange, readPersistedSession, dbSelectAll,
} from '../lib/supabase';
import type { RealtimeHealth } from '../lib/supabase';
import { newId, degreesFromLiters } from '../lib/utils';
import { errorMessage } from '../lib/errorMessage';

// ─── Null-or-zero sanitizer ────────────────────────────────────────────────────
// Converts empty-string or undefined to null so optional UUID / date FK columns
// never receive '' (which Postgres rejects with "invalid input syntax for uuid").
const nz = (v: any) => (v === '' || v === undefined ? null : v);

// ─── Types ─────────────────────────────────────────────────────────────────────

export type FuelType = 'ESSENCE' | 'GASOIL' | 'GPL' | 'DIESEL' | 'SUPER';

export interface Tank {
  id: string;
  name: string;
  type: FuelType;
  capacity: number;
  current: number;
  degrees: number;
  alertThreshold: number;
  notes?: string;
  /**
   * Cuve épinglée par l'utilisateur : elle remonte en TÊTE de l'écran Cuves et
   * de la liste du tableau de bord. Sur une station qui compte dix cuves, les
   * deux ou trois qui tournent vraiment doivent être sous les yeux sans faire
   * défiler — c'est tout ce que ce drapeau sert.
   */
  isFavorite?: boolean;
}

export interface Pump {
  id: string;
  number: string;
  name: string;
  /**
   * Primary cuve of the pump. It is no longer chosen by hand: the cuve now lives
   * on each pistolet, and this field mirrors the first pistolet's cuve so the
   * historical per-cuve accounting (brigades, fiche journalière, rapports)
   * keeps working unchanged.
   */
  tankId?: string;
  /** @deprecated Pistes were removed from the application. */
  trackId?: string;
  /** Derived from `tankId` — pumps no longer carry a hand-picked fuel type. */
  type?: FuelType;
  lastIndex: number;
  status: 'Actif' | 'Maintenance' | 'Hors service';
  currentBrigadeStartIndex?: number;
  /** Row creation date — screens list the pompes from the oldest to the newest. */
  createdAt?: string;
}

export interface PumpNozzle {
  id: string;
  pumpId: string;
  name: string;
  /** Cuve this pistolet draws from — chosen when the pistolet is created. */
  tankId?: string;
  lastIndex: number;
  startIndex: number;
  status: 'Actif' | 'Inactif';
  /** Row creation date — pistolets are listed in creation order inside a pompe. */
  createdAt?: string;
}

/** Cuve of a pistolet, falling back to its pump's cuve for legacy rows. */
export function nozzleTankId(nozzle: PumpNozzle, pumps: Pump[]): string | undefined {
  return nozzle.tankId || pumps.find(p => p.id === nozzle.pumpId)?.tankId;
}

/**
 * Pompes from the FIRST created to the LAST. Rows come back from Supabase
 * newest-first, so every screen that walks the pompes (brigade wizard, fiche…)
 * sorts through here to keep one stable, human-readable order. Pompes without a
 * creation date (legacy rows) fall back to their number.
 */
export function pumpsInCreationOrder<T extends Pump>(pumps: T[]): T[] {
  return [...pumps].sort((a, b) => {
    const at = a.createdAt ? Date.parse(a.createdAt) : NaN;
    const bt = b.createdAt ? Date.parse(b.createdAt) : NaN;
    if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return at - bt;
    if (Number.isFinite(at) !== Number.isFinite(bt)) return Number.isFinite(at) ? -1 : 1;
    return String(a.number || '').localeCompare(String(b.number || ''), 'fr', { numeric: true });
  });
}

/** Pistolets of one pompe, in creation order (name as the legacy fallback). */
export function nozzlesInCreationOrder(nozzles: PumpNozzle[]): PumpNozzle[] {
  return [...nozzles].sort((a, b) => {
    const at = a.createdAt ? Date.parse(a.createdAt) : NaN;
    const bt = b.createdAt ? Date.parse(b.createdAt) : NaN;
    if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return at - bt;
    if (Number.isFinite(at) !== Number.isFinite(bt)) return Number.isFinite(at) ? -1 : 1;
    return String(a.name || '').localeCompare(String(b.name || ''), 'fr', { numeric: true });
  });
}

/** Distinct cuves a pump serves, derived from its pistolets. */
export function pumpTankIds(pumpId: string, nozzles: PumpNozzle[], pumps: Pump[]): string[] {
  const ids = nozzles
    .filter(n => n.pumpId === pumpId)
    .map(n => nozzleTankId(n, pumps))
    .filter((v): v is string => !!v);
  const fallback = pumps.find(p => p.id === pumpId)?.tankId;
  if (ids.length === 0 && fallback) return [fallback];
  return Array.from(new Set(ids));
}

export interface Track {
  id: string;
  name: string;
}

export interface Driver {
  id: string;
  name: string;
  status?: string;
  phone?: string;
  email?: string;
  address?: string;
}

export interface Acompte {
  id: string;
  date: string;
  amount: number;
  description?: string;
  isPaid: boolean;
  monthPaid?: string;
}

export interface Absence {
  id: string;
  date: string;
  cost: number;
  description?: string;
  isPaid: boolean;
  monthPaid?: string;
}

export interface WorkerPaymentRecord {
  id: string;
  month: string;
  baseSalary: number;
  totalAcomptes: number;
  totalAbsences: number;
  bonusDecalage?: number;
  retenueDecalage?: number;
  netSalary: number;
  /** Alias of netSalary kept for the history views that read `amount`. */
  amount?: number;
  paymentDate: string;
  paymentMode: string;
  chequeNumber?: string;
  notes?: string;
  isPaid: boolean;
  /** `jour` payroll: the worked days settled by this payment (never re-listed). */
  paidDays?: string[];
  /** `mois` payroll: the months settled by this payment. */
  paidMonths?: string[];
  /** Pompiste: the décalage lines applied by this payment. */
  decalageIds?: string[];
  /** Optional bonus added on top of the net. */
  primeType?: 'percent' | 'amount';
  primeValue?: number;
  primeAmount?: number;
}

export interface Pompiste {
  id: string;
  name: string;
  phone?: string;
  email?: string;
  cin?: string;
  address?: string;
  photo?: string;      // URL (from bucket) or base64 (legacy)
  photoUrl?: string;   // Supabase bucket URL
  status: 'Actif' | 'Inactif';
  trackId?: string;
  chefId?: string;
  baseSalary: number;
  /** `mois` (default) pays a monthly salary; `jour` pays a daily rate. */
  salaryType?: 'jour' | 'mois';
  /** Weekdays worked (0 = Sunday … 6 = Saturday) — only used when salaryType = 'jour'. */
  workDays?: number[];
  /** Date the employee was declared to the CNAS (social security). */
  cnasDate?: string;
  hasAccess: boolean;
  username?: string;
  password?: string;
  authUserId?: string; // Supabase auth.users id (null = no account yet)
  permissions?: UserPermissions;
  paymentRecord?: WorkerPaymentRecord[];
  acomptes?: Acompte[];
  absences?: Absence[];
  hireDate?: string;
  decalageHistory?: {
    brigadeId: string;
    date: string;
    amount: number;
    type: 'BONUS' | 'RETENUE';
  }[];
}

export interface BrigadeChef {
  id: string;
  name: string;
  phone?: string;
  cin?: string;
  email?: string;
  address?: string;
  photo?: string;
  photoUrl?: string;
  status: 'Actif' | 'Inactif' | 'En service' | 'En congé' | 'Congé';
  baseSalary: number;
  hireDate?: string;
  hasAccess: boolean;
  username?: string;
  password?: string;
  authUserId?: string;
  permissions?: UserPermissions;
  pompisteIds: string[];
  acomptes?: Acompte[];
  absences?: Absence[];
  paymentRecord?: WorkerPaymentRecord[];
  decalageHistory?: {
    brigadeId: string;
    date: string;
    amount: number;
    type: 'BONUS' | 'RETENUE';
  }[];
}

export interface GerantWorker {
  id: string;
  name: string;
  phone?: string;
  cin?: string;
  email?: string;
  address?: string;
  photo?: string;
  photoUrl?: string;
  status: 'Actif' | 'Inactif';
  baseSalary: number;
  salaryType?: 'jour' | 'mois';
  workDays?: number[];
  cnasDate?: string;
  hireDate?: string;
  hasAccess: boolean;
  username?: string;
  password?: string;
  authUserId?: string;
  permissions?: UserPermissions;
  paymentRecord?: WorkerPaymentRecord[];
  acomptes?: Acompte[];
  absences?: Absence[];
}

export interface MagasinWorker {
  id: string;
  name: string;
  phone?: string;
  cin?: string;
  email?: string;
  address?: string;
  photo?: string;
  photoUrl?: string;
  status: 'Actif' | 'Inactif';
  baseSalary: number;
  salaryType?: 'jour' | 'mois';
  workDays?: number[];
  cnasDate?: string;
  hireDate?: string;
  hasAccess: boolean;
  username?: string;
  password?: string;
  authUserId?: string;
  permissions?: UserPermissions;
  paymentRecord?: WorkerPaymentRecord[];
  acomptes?: Acompte[];
  absences?: Absence[];
}

export interface Brigade {
  id: string;
  /**
   * Instant de CRÉATION de la fiche, tel que la base l'a posé (`created_at`).
   * `date` ne dit que le jour couvert par la brigade : deux brigades saisies le
   * même jour, ou une brigade d'hier enregistrée ce matin, ne se départagent
   * que par celui-ci. C'est lui qui met la liste dans l'ordre « la dernière
   * créée en tête ».
   */
  createdAt?: string;
  date: string;
  shift: 'Matin' | 'Soir' | 'Nuit';
  chefId: string;
  status: 'Planifiée' | 'Ouverte' | 'Clôturée' | 'Fermée' | 'En attente';
  startTimestamp?: string;
  endTimestamp?: string;
  startTime?: string;
  endTime?: string;
  startDatetime?: string;   // ISO timestamp replacing separate date+startTime
  endDatetime?: string;     // ISO timestamp replacing separate date+endTime
  isActive: boolean;
  notes?: string;
  printedAt?: string;
  pompisteIds?: string[];
  startIndices?: Record<string, number>;
  endIndices?: Record<string, number>;
  startTankLevels?: Record<string, { degrees: number; liters: number }>;
  /**
   * Niveau des cuves en fin de brigade. `measured` distingue la JAUGE relevée à
   * la main — celle qui sert au calcul du décalage — du niveau simplement déduit
   * du volume débité par les pistolets. Absent sur les brigades enregistrées
   * avant l'ajout du drapeau : elles sont alors traitées comme un relevé.
   */
  endTankLevels?: Record<string, { degrees: number; liters: number; measured?: boolean }>;
  pompisteData?: Record<string, {
    litersSold: number;
    theoretical: number;
    collected: { cash: number; bons: number; cheques: number };
    totalCollected: number;
    decalage: number;
    pricePerLiter: number;
  }>;
  pompisteAssignments?: Array<{
    pompisteId: string;
    trackId: string;
    present: boolean;
    chefActingAsPompiste?: boolean;
  }>;
  startNozzleIndices?: Record<string, number>;
  endNozzleIndices?: Record<string, number>;
  activeNozzleIds?: string[];
  canReactivate?: boolean;
  /** Pompes held by each pompiste on this brigade (several per pompiste). */
  pompistePumpAssignments?: Array<{ pompisteId: string; pumpIds: string[] }>;
  /**
   * Cash instalments handed over during the brigade, timed to the minute. They
   * add up to what the pompiste actually gave and justify the décalage against
   * the theoretical takings.
   */
  versements?: Array<{ id: string; pompisteId: string; amount: number; at: string; notes?: string }>;
}

export interface BrigadeAccountingJustification {
  id: string;
  accountingId: string;
  /** For a TPE justification: the bank account of that terminal, credited on save. */
  bankAccountId?: string;
  clientId: string;
  amount: number;
  clientType?: string;
  paymentMode?: string;
  notes?: string;
  // 'EXPENSE' : une dépense payée sur les espèces de la brigade (nom + montant,
  // description facultative). Elle justifie le reste au même titre qu'un bon,
  // sans client ni compte bancaire.
  justificationType?: 'CLIENT' | 'TAG' | 'TPE' | 'EXPENSE'; // default 'CLIENT'
  clientName?: string;    // optional free-text name for TAG/TPE (or the expense label)
  /**
   * La catégorie d'une justification EXPENSE — celle de l'écran Dépenses
   * (`settings.expenseCategories`). Facultative : sans elle, la dépense écrite
   * dans l'écran Dépenses est classée « Dépense brigade ».
   */
  expenseCategory?: string;
  fuelType?: string;      // e.g. 'SUPER', 'DIESEL'
  liters?: number;        // how many liters
  pricePerLiter?: number; // auto-filled from settings
  trackId?: string;       // which piste (track)
  pompisteId?: string;    // which pompiste
}

export interface TpeTransaction {
  id: string;
  brigadeId: string;
  accountingId?: string;
  date: string;
  mode: 'TAG' | 'TPE';
  clientName?: string;
  clientId?: string;
  fuelType: string;
  liters: number;
  pricePerLiter: number;
  amount: number;
  trackId?: string;
  trackName?: string;
  pompisteId?: string;
  pompisteName?: string;
  notes?: string;
  createdAt: string;
}

export interface BrigadeAccounting {
  id: string;
  brigadeId: string;
  totalDue: number;
  cashReceived: number;
  rest: number;
  tankSummary: any[];
  nozzleSummary: any[];
  decalageSummary: Record<string, any>;
  pompisteSummary?: Record<string, any>;
  cuveVerifications: Record<string, { verified: boolean; corrected: boolean; correctedValue?: number }>;
  nozzleVerifications: Record<string, { verified: boolean; corrected: boolean; correctedValue?: number }>;
  restAssignedWorkerType?: string;
  restAssignedWorkerId?: string;
  restAssignedAmount: number;
  status: 'draft' | 'completed';
  createdBy?: string;
  justifications?: BrigadeAccountingJustification[];
}

export interface Client {
  id: string;
  name: string;
  phone?: string;
  cin?: string;
  email?: string;
  address?: string;
  contactPerson?: string;
  balance: number;
  debt: number;
  creditLimit: number;
  paymentDelay: number;
  type: 'PARTICULIER' | 'ENTREPRISE' | 'GOUVERNEMENT';
  paymentMode: 'CASH' | 'CREDIT' | 'ADVANCE';
  nif?: string;
  nis?: string;
  article?: string;
  rc?: string;
  advanceBalance?: number;
  /**
   * ─── L'OUVERTURE DU COMPTE ─────────────────────────────────────────────────
   * Ce que le client devait DÉJÀ (ou avait déjà versé) le jour où sa fiche a été
   * créée. Le montant était jusqu'ici écrit dans les seules colonnes `debt` /
   * `balance` : le journal du client — la source que TOUS les écrans lisent
   * désormais — n'en savait rien, l'historique s'ouvrait donc vide et le rapport
   * général ne comptait pas la créance. C'est maintenant une ligne du compte.
   */
  openingDebt?: number;
  openingAdvance?: number;
  /** Date de la reprise — la création de la fiche à défaut. */
  openingDate?: string;
  openingNotes?: string;
  createdAt?: string;
  appointments?: ClientAppointment[];
  transactionHistory: {
    id: string;
    date: string;
    type: 'RECHARGE' | 'PAYMENT' | 'SALE';
    amount: number;
    mode?: string;
    receiptNumber?: string;
    receiptPhoto?: string;
    notes?: string;
  }[];
}

export interface SupplierDebtPayment {
  id: string;
  purchaseId?: string;
  deliveryNoteId?: string;
  date: string;
  amount: number;
  totalDue: number;
  rest: number;
  paymentMode: 'ESPECES' | 'CHEQUE' | 'VIREMENT';
  chequeNumber?: string;
  notes?: string;
}

export interface SupplierAppointment {
  id: string;
  purchaseId?: string;
  date: string;
  amount: number;
  notes?: string;
  isPaid: boolean;
}

export interface ClientAppointment {
  id: string;
  saleId?: string;
  date: string;
  amount: number;
  notes?: string;
  isPaid: boolean;
}

export interface Supplier {
  id: string;
  ref?: string;
  name: string;
  contact?: string;
  phone?: string;
  email?: string;
  address?: string;
  balance: number;
  totalPurchases: number;
  nif?: string;
  nis?: string;
  article?: string;
  rc?: string;
  type?: 'Carburant' | 'Magasin';
  debtPayments?: SupplierDebtPayment[];
  appointments?: SupplierAppointment[];
}

export interface ProductBrand {
  id: string;
  name: string;
}

export interface Product {
  id: string;
  ref?: string;
  name: string;
  category: string;
  buyPrice: number;
  sellingPrice: number;
  stock: number;
  minStock: number;
  barcode?: string;
  image?: string;    // URL (bucket) or base64 (legacy)
  imageUrl?: string; // Supabase bucket URL
  unit: string;
  brand?: string;
  brandId?: string;
  lastSellingPrice?: number;
  tvaRate?: number;
  sellByDetails?: boolean;
  detailCapacity?: number;
  detailUnit?: string;
}

export interface Expense {
  id: string;
  date: string;
  category: string;
  amount: number;
  description: string;
  paymentMode?: string;
  chequeNumber?: string;
  /** Bordereau of a virement / versement, when the money left a bank account. */
  bordereauNumber?: string;
  /**
   * Account the money actually left. En espèces, c'est la caisse de l'activité
   * qui paie (`CAISSE_CARBURANT`, `CAISSE_CAFETERIA`…) — la caisse générale
   * uniquement pour une dépense de la Finance ; sinon un `BankAccount.id`.
   * La dépense apparaît alors dans l'historique de ce compte.
   */
  accountId?: string;
  /**
   * L'activité qui SUPPORTE la dépense — c'est elle qui la paie et c'est dans
   * son rapport qu'elle pèse. Absent sur les dépenses saisies avant ce choix :
   * elles étaient toutes portées par le Carburant (voir `expensePartOf`).
   */
  part?: TreasuryPart;
  paidBy?: string;
  recipient?: string;
  status?: string;
  receipt?: string;   // URL or base64
  receiptUrl?: string;
  createdBy?: string;
  /**
   * ─── UNE DÉPENSE NÉE D'UNE BRIGADE ──────────────────────────────────────
   *
   * La comptabilité d'une brigade peut justifier son reste « par dépense » :
   * le pompiste a payé quelque chose avec les espèces de la brigade et remet
   * d'autant moins. Cette dépense-là est alors écrite ICI, dans l'écran
   * Dépenses, pour qu'elle pèse dans le résultat du Carburant comme n'importe
   * quelle autre charge — et pour qu'on puisse la retrouver.
   *
   * Elle ne SORT en revanche d'AUCUNE caisse : l'argent n'y est jamais entré,
   * puisque la brigade a remis son montant en moins. Toute lecture de
   * trésorerie doit donc l'écarter — voir `isBrigadeExpense`.
   */
  brigadeId?: string;
  /** La justification de brigade dont elle est née (son propre `id`). */
  brigadeJustificationId?: string;
  /** Le pompiste sur le lot duquel la dépense a été justifiée. */
  pompisteId?: string;
}

// ─── Treasury: general cash box + bank accounts ────────────────────────────────

/** A bank account of the station. `balance` is the live solde. */
export interface BankAccount {
  id: string;
  name: string;             // bank name, e.g. "BNA — Mostaganem"
  accountNumber?: string;
  initialBalance: number;   // solde at creation
  balance: number;          // current solde (maintained by the ledger)
  notes?: string;
  createdAt: string;
}

/** Pseudo-account id of the general cash box in the treasury ledger. */
export const CAISSE_ID = 'CAISSE' as const;

/**
 * Pseudo-account id of the cash box of ONE activity of the station. Money can
 * be moved from the caisse of a part (Carburant, Cafétéria, Lavage) to a bank
 * account or to another caisse exactly like from the caisse générale: the
 * movement is a single `TRANSFER` line whose `accountFrom` / `accountTo` hold
 * these ids, so both sides can never disagree.
 */
export const CAISSE_PART_ID = {
  carburant: 'CAISSE_CARBURANT',
  cafeteria: 'CAISSE_CAFETERIA',
  lavage: 'CAISSE_LAVAGE',
} as const;

/** Every cash box of the station, general one included. */
export const CASH_ACCOUNT_IDS: string[] = [CAISSE_ID, ...Object.values(CAISSE_PART_ID)];

/** Display name of any account id used in the ledger. */
export const CASH_ACCOUNT_LABEL: Record<string, string> = {
  [CAISSE_ID]: 'Caisse générale',
  [CAISSE_PART_ID.carburant]: 'Caisse Carburant',
  [CAISSE_PART_ID.cafeteria]: 'Caisse Cafétéria',
  [CAISSE_PART_ID.lavage]: 'Caisse Lavage & Vidange',
};

/** `true` when the id designates a cash box rather than a bank account. */
export const isCashAccount = (id?: string): boolean => !!id && CASH_ACCOUNT_IDS.includes(id);

/**
 * Readable name of an `accountFrom` / `accountTo`: a cash box, a bank account,
 * or the outside world when the id is empty.
 */
export function accountLabelOf(
  id: string | undefined,
  accounts: Pick<BankAccount, 'id' | 'name'>[],
  fallback = 'Externe',
): string {
  if (!id) return fallback;
  return CASH_ACCOUNT_LABEL[id] || accounts.find(a => a.id === id)?.name || fallback;
}

/**
 * The nature of a treasury movement. `DEPOSIT` / `WITHDRAW` are manual cash
 * operations on the general caisse; `TRANSFER` moves money between the caisse
 * and a bank account (or between two bank accounts); the remaining kinds are
 * written automatically by the business screens so the ledger tells the whole
 * story of the station's money.
 */
export type TreasuryKind =
  | 'DEPOSIT' | 'WITHDRAW' | 'TRANSFER'
  | 'PURCHASE' | 'SALE' | 'EXPENSE' | 'BRIGADE' | 'TPE' | 'SALARY' | 'ADJUST';

/** Which activity of the station the movement belongs to. */
export type TreasuryPart = 'carburant' | 'cafeteria' | 'lavage' | 'systeme';

/** Les activités qui tiennent leur PROPRE caisse — la Finance tient la générale. */
export const TREASURY_PARTS: TreasuryPart[] = ['carburant', 'cafeteria', 'lavage', 'systeme'];

/**
 * La caisse d'où sortent les ESPÈCES d'une activité : son propre coffre, et la
 * caisse générale seulement pour la Finance.
 *
 * C'est la règle qui manquait aux dépenses : payée en espèces, une dépense de
 * la Cafétéria vidait la caisse GÉNÉRALE — l'activité qui la supportait, elle,
 * gardait un tiroir plein d'un argent déjà dépensé.
 */
export const cashAccountOfPart = (part?: TreasuryPart): string =>
  (part && (CAISSE_PART_ID as Record<string, string>)[part]) || CAISSE_ID;

/** L'activité dont un coffre est le tiroir (`undefined` pour la caisse générale). */
export const partOfCashAccount = (id?: string): TreasuryPart | undefined =>
  (Object.keys(CAISSE_PART_ID) as (keyof typeof CAISSE_PART_ID)[])
    .find(k => CAISSE_PART_ID[k] === id);

/**
 * L'activité qui supporte une dépense. Les dépenses saisies avant que ce choix
 * existe n'en portent aucune : elles étaient toutes comptées au Carburant (par
 * la caisse comme par le rapport), c'est donc là qu'elles restent.
 */
export const expensePartOf = (e: { part?: string | null } | null | undefined): TreasuryPart =>
  ((e?.part as TreasuryPart) || 'carburant');

/**
 * Une dépense née d'une justification de brigade.
 *
 * Son montant est DÉJÀ retranché des espèces remises par la brigade : le
 * pompiste l'a réglée sur le tiroir avant de rendre le reste. La retirer une
 * seconde fois d'une caisse compterait le même argent deux fois — toutes les
 * lectures de trésorerie (caisse Carburant, Caisse Générale, journal) doivent
 * donc l'ignorer. Elle reste en revanche une CHARGE à part entière dans les
 * rapports de résultat.
 */
export const isBrigadeExpense = (
  e: { brigadeId?: string | null } | null | undefined,
): boolean => !!(e && e.brigadeId);

/**
 * One line of the station's money ledger. `accountFrom` / `accountTo` hold
 * either `CAISSE_ID` (the general cash box), a `BankAccount.id`, or `undefined`
 * when the money comes from / goes to the outside world (a client, a supplier…).
 */
export interface TreasuryTransaction {
  id: string;
  date: string;
  kind: TreasuryKind;
  amount: number;
  description?: string;
  accountFrom?: string;
  accountTo?: string;
  part: TreasuryPart;
  /** Origin document, e.g. `{ refType: 'purchase', refId: 'pur-12' }`. */
  refType?: string;
  refId?: string;
  chequeNumber?: string;
  bordereauNumber?: string;
  createdBy?: string;
  createdAt: string;
}

/**
 * Écarte les DOUBLONS d'encaissement de brigade au grand livre.
 *
 * Une brigade n'écrit qu'UNE ligne d'espèces (`kind === 'BRIGADE'`) vers un
 * tiroir. Mais ré-enregistrer la comptabilité d'une brigade pouvait laisser
 * l'ancienne ligne en place : deux encaissements pour la même brigade, et la
 * caisse — donc toute la trésorerie — gonflée d'autant. Vu en production sur la
 * brigade du 29/08, comptée à la fois 1 220 425 ET 1 221 725 (créées à 11 min
 * d'écart) : +1 220 425 de trop dans la caisse générale.
 *
 * On ne garde, par brigade, que la ligne d'espèces la PLUS RÉCENTE — celle que
 * la dernière sauvegarde a écrite. Rien d'autre n'est touché : les lignes
 * TAG/TPE d'une brigade portent une nature distincte (`kind` ≠ `BRIGADE`) même
 * quand elles partagent son `refId`, et les règlements MULTIPLES d'un même achat
 * (`kind === 'PURCHASE'`) sont autant de vrais versements — les fondre
 * effacerait de l'argent réellement payé.
 */
export function dedupeLedger(txs: TreasuryTransaction[]): TreasuryTransaction[] {
  const keep = new Map<string, TreasuryTransaction>();
  for (const t of txs) {
    if (t.kind !== 'BRIGADE' || !t.refId) continue;
    const cur = keep.get(t.refId);
    if (!cur || new Date(t.createdAt).getTime() >= new Date(cur.createdAt).getTime()) {
      keep.set(t.refId, t);
    }
  }
  if (keep.size === 0) return txs;
  return txs.filter(t =>
    t.kind !== 'BRIGADE' || !t.refId || keep.get(t.refId)!.id === t.id);
}

/** Net effect of the ledger on one account id (`CAISSE_ID` or a bank id). */
export function ledgerNetFor(accountId: string, txs: TreasuryTransaction[]): number {
  let net = 0;
  for (const t of dedupeLedger(txs)) {
    if (t.accountTo === accountId) net += t.amount;
    if (t.accountFrom === accountId) net -= t.amount;
  }
  return net;
}

/**
 * Le sens NATUREL d'une écriture, quand elle ne dit pas de quel compte elle part
 * ou dans lequel elle arrive (lignes anciennes, saisies sans compte).
 */
const OUTGOING_TX_KINDS = ['WITHDRAW', 'PURCHASE', 'EXPENSE', 'SALARY'];
const INCOMING_TX_KINDS = ['DEPOSIT', 'SALE', 'BRIGADE', 'ADJUST'];

/**
 * Effet d'une ligne du grand livre sur les ESPÈCES de la station — tous tiroirs
 * confondus (caisse générale ET coffres des activités).
 *
 * C'est le seul signe qui vaille pour un journal de caisse : seuls les deux
 * comptes de la ligne disent où l'argent a bougé. Le signer sur sa NATURE —
 * « un achat, une dépense, un salaire, donc de l'argent qui sort de la caisse »
 * — comptait comme un décaissement d'espèces tout ce qui était réglé par
 * VIREMENT BANCAIRE : le compte bancaire était bien débité, et la Caisse
 * Générale retirait le même montant une seconde fois d'un tiroir qui ne l'avait
 * jamais contenu. Un encaissement TPE, lui, arrive en banque et gonflait les
 * entrées de la caisse pour la même raison.
 *
 * Un mouvement qui se joue entièrement en banque vaut donc zéro : l'argent a
 * bougé, les espèces non. D'un tiroir vers un autre, il est lu depuis le tiroir
 * SOURCE — c'est celui-là que la ligne porte (`tx.part`), et c'est bien de
 * là que l'argent est parti.
 */
export function cashEffectOf(
  t: Pick<TreasuryTransaction, 'kind' | 'amount' | 'accountFrom' | 'accountTo'>,
): number {
  const amount = Number(t.amount) || 0;
  if (!amount) return 0;
  const cashIn = t.accountTo ? isCashAccount(t.accountTo) : INCOMING_TX_KINDS.includes(t.kind);
  const cashOut = t.accountFrom ? isCashAccount(t.accountFrom) : OUTGOING_TX_KINDS.includes(t.kind);
  if (cashIn && cashOut) return -amount;
  return (cashIn ? amount : 0) - (cashOut ? amount : 0);
}

/**
 * Montant de l'opération signé du point de vue de la TRÉSORERIE (espèces ET
 * banque) : ce qu'elle a réellement fait bouger, même quand aucun tiroir n'a été
 * ouvert. Un virement interne vaut zéro — l'argent n'a fait que changer de place.
 */
export function treasuryEffectOf(
  t: Pick<TreasuryTransaction, 'kind' | 'amount' | 'accountFrom' | 'accountTo'>,
): number {
  const amount = Number(t.amount) || 0;
  if (!amount || t.kind === 'TRANSFER') return 0;
  return OUTGOING_TX_KINDS.includes(t.kind) ? -amount : amount;
}

/**
 * Effet d'UNE ligne du grand livre sur la caisse d'UNE activité.
 *
 * La caisse d'une activité, c'est l'argent liquide qu'elle détient — QUEL QUE
 * SOIT le tiroir où il se trouve : son propre coffre (`CAISSE_CARBURANT`…) ou la
 * caisse générale, quand le mouvement lui est imputé. Un dépôt saisi dans la
 * Caisse Générale avec « Carburant » en partie concernée entre bien dans la
 * caisse Carburant : il n'était compté nulle part, la partie qui le portait
 * n'étant lue que sur son coffre.
 *
 * Les deux bouts sont examinés séparément, ce qui donne la bonne réponse même
 * quand les deux appartiennent à l'activité : un virement de son coffre vers la
 * caisse générale ne fait que déplacer son argent, et vaut donc zéro pour elle.
 */
export function partCashEffect(part: TreasuryPart, t: TreasuryTransaction): number {
  const coffer = (CAISSE_PART_ID as Record<string, string>)[part];
  /** Ce bout du mouvement est-il un tiroir de CETTE activité ? */
  const mine = (id?: string) => !!id && (id === coffer || (id === CAISSE_ID && t.part === part));
  return (mine(t.accountTo) ? t.amount : 0) - (mine(t.accountFrom) ? t.amount : 0);
}

/**
 * Les opérations MANUELLES du grand livre qui touchent la caisse d'une activité
 * — dépôts, retraits, virements, ajustements.
 *
 * Les lignes nées d'un document (`refType`) sont écartées : achats, dépenses,
 * brigades et règlements clients sont déjà comptés depuis leur document. Sans
 * ce filtre, chaque encaissement de brigade compterait deux fois.
 */
export function partCashLedgerLines(
  part: TreasuryPart, txs: TreasuryTransaction[],
): { tx: TreasuryTransaction; amount: number }[] {
  const out: { tx: TreasuryTransaction; amount: number }[] = [];
  for (const t of txs) {
    if (t.refType) continue;
    const amount = partCashEffect(part, t);
    if (amount) out.push({ tx: t, amount });
  }
  return out;
}

/** Live solde of a bank account: its opening balance plus every movement. */
export function bankBalanceOf(
  account: Pick<BankAccount, 'id' | 'initialBalance'>,
  txs: TreasuryTransaction[],
): number {
  return account.initialBalance + ledgerNetFor(account.id, txs);
}

/** Live solde of the general cash box (pure ledger, no opening balance). */
export function caisseBalanceOf(txs: TreasuryTransaction[]): number {
  return ledgerNetFor(CAISSE_ID, txs);
}

export interface DeliveryNote {
  id: string;
  date: string;
  supplierId: string;
  tankId: string;
  liters: number;
  pricePerLiter: number;
  status: 'Reçu' | 'En attente';
  total: number;
  expiryDate?: string;
  photos?: string[];   // URLs
  blNumber?: string;
  blDate?: string;
  creationDate?: string;
  immatriculation?: string; // car plate, optional
  driverId?: string;         // chauffeur (FK to drivers)
  items?: DeliveryNoteItem[]; // multi-tank items
  payments: {
    id: string;
    date: string;
    amount: number;
    mode: string;
    receiptNumber?: string;
    receiptPhoto?: string;
  }[];
}

// Multi-tank items on a single Bon de Livraison
export interface DeliveryNoteItem {
  id: string;
  deliveryNoteId: string;
  tankId: string;
  liters: number;
  pricePerLiter: number;
  total: number;
}

// Fuel Invoice (Facturation)
export interface FuelInvoice {
  id: string;
  invoiceNumber: string;
  invoiceDate: string;
  creationDate: string;
  receptionDate?: string;
  deliveryNoteIds: string[]; // linked BL ids
  tvaActive: boolean;
  tvaRate: number;
  subtotal: number;
  tvaAmount: number;
  total: number;
  amountPaid: number;
  rest: number;
  status: 'Payé' | 'Non Payé' | 'Partiel';
  appointmentDate?: string;
  appointmentAmount?: number;
  appointmentNotes?: string;
  invoiceImageUrl?: string;
  notes?: string;
}

// Fuel Receipt (Paiements)
export interface FuelReceipt {
  id: string;
  receiptNumber: string;
  receiptDate: string;
  creationDate: string;
  invoiceIds: string[];        // linked invoice ids (empty = debt payment)
  totalInvoiced: number;
  amountPaid: number;
  rest: number;
  isDebtPayment: boolean;      // true when no invoices linked
  receiptImageUrl?: string;
  notes?: string;
}

export interface PurchaseItem {
  productId?: string;
  productName: string;
  quantity: number;
  buyPrice: number;
  sellingPrice: number;
  minStock?: number;
  unit?: string;
  total: number;
  tankId?: string;
  tvaActive?: boolean;
  tvaRate?: number;
}

export interface PurchasePayment {
  id: string;
  date: string;
  amount: number;
  mode: 'ESPECES' | 'CHEQUE' | 'VIREMENT';
  chequeNumber?: string;
  /** Numéro de bordereau (optional, printed on the invoice). */
  bordereauNumber?: string;
  /**
   * Where the money came from: `CAISSE_ID` for cash, or a `BankAccount.id`.
   * Bank payments are subtracted from that account through the treasury ledger.
   */
  accountId?: string;
  notes?: string;
}

export interface Purchase {
  id: string;
  date: string;
  supplierId: string;
  invoiceNumber?: string;
  dueDate?: string;
  driverId?: string;
  items: PurchaseItem[];
  total: number;
  amountPaid: number;
  rest: number;
  /**
   * `Dette` / `Dette partielle` : la facture n'est pas soldée, le reste est dû
   * au fournisseur et remonte dans les dettes fournisseurs (`lib/supplierDebt`).
   * `Partiel` et `À payer` sont les libellés historiques des mêmes situations —
   * conservés pour que les achats déjà enregistrés restent lisibles.
   */
  status: 'Payé' | 'Dette' | 'Dette partielle' | 'Partiel' | 'À payer' | 'En attente livraison';
  paymentMode?: 'ESPECES' | 'CHEQUE' | 'CREDIT' | 'VIREMENT';
  chequeNumber?: string;
  linkedDeliveryNoteId?: string;
  payments: PurchasePayment[];
  notes?: string;
  type: 'COMMANDE' | 'RECEPTION';
  receivedQuantities?: { [productId: string]: number };
  tvaRate?: number;
  tvaActive?: boolean;
  tankId?: string;
  receiptPhoto?: string;
  /** Numéro du bon de livraison saisi sur l'achat carburant. */
  blNumber?: string;
  /** Remise: en pourcentage du sous-total ou en montant fixe. */
  discountType?: 'percent' | 'amount';
  discountValue?: number;
  /** Montant de la remise réellement déduit du sous-total. */
  discountAmount?: number;
  /** Sous-total hors remise et hors TVA. */
  subtotal?: number;
  tvaAmount?: number;

  // ── Rendez-vous de paiement ────────────────────────────────────────────────
  /**
   * Quand il est activé à la création de l'achat, un rappel est affiché en haut
   * du tableau de bord jusqu'à ce que la dette soit réglée : le fournisseur doit
   * être payé à `appointmentDate`.
   */
  appointmentActive?: boolean;
  /** Date à laquelle le paiement est attendu (YYYY-MM-DD). */
  appointmentDate?: string;
  /** Montant attendu ce jour-là ; vide ⇒ le reste dû. */
  appointmentAmount?: number;
  appointmentNotes?: string;
  /** Passe à `true` dès que la dette est soldée (ou manuellement). */
  appointmentPaid?: boolean;
  appointmentPaidAt?: string;
}

export interface FuelSale {
  id: string;
  date: string;
  pumpId: string;
  liters: number;
  pricePerLiter: number;
  total: number;
  paymentMode: 'ESPECES' | 'BON' | 'CHEQUE' | 'CREDIT' | 'AVANCE';
  clientId?: string;
  bonNumber?: string;
  bonPhoto?: string;
  bonPhotoUrl?: string;
  pompisteId: string;
  brigadeId: string;
}

export interface ShopSale {
  id: string;
  date: string;
  clientId?: string;
  sellerId?: string;
  items: { productId: string; productName: string; quantity: number; price: number; tva?: number }[];
  subtotal: number;
  tvaAmount?: number;
  total: number;
  paymentMode: 'ESPECES' | 'CHEQUE' | 'CREDIT' | 'AVANCE' | 'BON';
  chequeNumber?: string;
  bonNumber?: string;
  bonPhoto?: string;
  bonPhotoUrl?: string;
  amountPaid?: number;
  rest?: number;
  status: 'Payé' | 'Dette';
  notes?: string;
  printedAt?: string;
  invoiceImageUrl?: string;
}

export interface InventoryPumpIndex {
  pumpId: string;
  systemIndex: number;
  actualIndex: number;
  gap: number;
}

export interface Inventory {
  id: string;
  name?: string;
  description?: string;
  date: string;
  user: string;
  type?: 'Carburant' | 'Magasin';
  status: 'En cours' | 'Validé' | 'Comparé';
  fuelGaps: {
    tankId: string; systemQty: number; actualQty: number; degrees?: number; gap: number; value: number;
  }[];
  pumpIndexGaps?: InventoryPumpIndex[];
  productGaps: {
    productId: string; systemQty: number; actualQty: number; gap: number; value: number;
  }[];
  adjustmentReason?: string;
  adjustedAt?: string;
}

export interface UserPermission {
  voir: boolean; creer: boolean; modifier: boolean; supprimer: boolean;
  imprimer: boolean; exporter: boolean; scanner: boolean; generer: boolean;
}

export interface UserPermissions {
  [moduleId: string]: UserPermission;
}

/** Every role the app can be signed in as. `module_worker` is an employee of one
 *  of the business parts (Restaurant / Cafétéria / Lavage / Magasin). */
export type AppUserRole =
  | 'admin' | 'pompiste' | 'chef_brigade' | 'gerant' | 'magasin' | 'module_worker';

/** Connected employee of a business part, resolved at login from Supabase. */
export interface ModuleWorkerSession {
  id: string;
  moduleKey: 'cafeteria' | 'lavage';
  name: string;
  roleName?: string;
  /** Flat map keyed `"<interface>.<action>"`, e.g. `"stock.voir"`. */
  permissions: Record<string, boolean>;
}

/** A reusable, named set of permissions the admin can save per role and apply
 *  to any worker with one click (see the Template Manager page). */
export interface PermissionTemplate {
  id: string;
  name: string;
  role: 'pompiste' | 'chef_brigade' | 'gerant' | 'magasin';
  permissions: UserPermissions;
}

export interface User {
  id: string;
  name: string;
  username?: string;
  email: string;
  role: string;
  permissions: UserPermissions;
  status: 'Actif' | 'Inactif';
  avatarUrl?: string;
}

export interface StationSettings {
  name: string;
  logo?: string;
  logoUrl?: string;
  address?: string;
  phone?: string;
  email?: string;
  fiscalId?: string;
  rc?: string;
  fuelPrices: Record<FuelType, number>;
  fuelBuyPrices: Record<FuelType, number>;
  conversionTables: Record<string, { degree: number; liters: number }[]>;
  productCategories: string[];
  expenseCategories: string[];
  productUnits?: string[];
  decalagePositifActif?: boolean;
  decalageNegatifActif?: boolean;
  decalagePositifSeuil?: number;  // threshold below which positive décalage alert is suppressed
  decalageNegatifSeuil?: number;  // threshold below which negative décalage alert is suppressed
}

export interface BrigadeDecalageAlert {
  id: string;
  brigadeId: string;
  brigadeDate: string;
  startDatetime?: string;
  endDatetime?: string;
  chefId?: string;
  chefName?: string;
  alertType: 'CORRECT' | 'RETOUR_CUVE' | 'VENTE_DIRECTE';
  tankId?: string;
  tankName?: string;
  pompisteId?: string;
  pompisteName?: string;
  decalageLiters: number;
  decalageAmount: number;
  workersInfo: Array<{ id: string; name: string; role: string }>;
  isDismissed: boolean;
  createdAt: string;
}

export interface DailyReport {
  id: string;
  date: string;
  fuelRevenue: number;
  shopRevenue: number;
  totalExpenses: number;
  cashToDeposit: number;
  tankVariations: { tankId: string; startLiters: number; endLiters: number }[];
  brigadeIds: string[];
}

export interface AppState {
  tanks: Tank[];
  pumps: Pump[];
  pumpNozzles: PumpNozzle[];
  tracks: Track[];
  pompistes: Pompiste[];
  brigadeChefs: BrigadeChef[];
  brigades: Brigade[];
  brigadeAccountings: BrigadeAccounting[];
  brigadeDecalageAlerts: BrigadeDecalageAlert[];
  tpeTransactions: TpeTransaction[];
  clients: Client[];
  suppliers: Supplier[];
  products: Product[];
  expenses: Expense[];
  bankAccounts: BankAccount[];
  treasuryTransactions: TreasuryTransaction[];
  deliveryNotes: DeliveryNote[];
  fuelInvoices: FuelInvoice[];
  fuelReceipts: FuelReceipt[];
  purchases: Purchase[];
  fuelSales: FuelSale[];
  shopSales: ShopSale[];
  inventories: Inventory[];
  dailyReports: DailyReport[];
  settings: StationSettings;
  users: User[];
  permissionTemplates: PermissionTemplate[];
  toasts: ToastMessage[];
  activityLog: { id: string; timestamp: string; userId: string; action: string; details: string }[];
  isRtl: boolean;
  gerants: GerantWorker[];
  magasinWorkers: MagasinWorker[];
  productBrands: ProductBrand[];
  drivers: Driver[];
  currentUserRole: AppUserRole;
  currentUserId?: string;
  currentUserName?: string;
  currentUserAvatarUrl?: string;
  currentUserPermissions?: UserPermissions;
  /** Set only for `module_worker` sessions — the employee of a business part
   *  (Restaurant / Cafétéria / Lavage / Magasin) and their `iface.action` grants. */
  currentModuleWorker?: ModuleWorkerSession;
  isLoading: boolean;
  /**
   * L'application est affichée mais l'historique (brigades, trésorerie,
   * ventes…) arrive encore en arrière-plan. Les écrans qui CALCULENT à partir
   * de cet historique avant d'écrire (une nouvelle brigade part de l'index de
   * fin de la précédente) attendent qu'il soit `false`.
   */
  isSyncing?: boolean;
  /**
   * Statut de chargement PAR ressource. Il remplace le message générique « Délai
   * de chargement dépassé » par un état fiable et des erreurs identifiables table
   * par table : un écran peut dire précisément « Ventes carburant : échec de
   * lecture » au lieu d'afficher une liste vide trompeuse.
   */
  hydration?: HydrationStatus;
}

// ─── Empty initial state (data comes from Supabase) ───────────────────────────
export const DEFAULT_PRODUCT_UNITS = ['Pièce', 'Litre', 'Kg', 'Carton', 'Pack', 'Bidon'];

/**
 * Paramètres avant que la base ait répondu.
 *
 * Aucun PRIX n'y figure : ils valaient autrefois 14,80 / 12,50 DA, et une station
 * dont la ligne `station_settings` ne portait pas encore ses tarifs voyait donc
 * ses ventes valorisées à des prix qui n'étaient pas les siens. Un zéro est faux
 * de façon visible ; un prix inventé, lui, se glisse dans les totaux sans que
 * personne le remarque. Les listes de catégories et d'unités restent, elles :
 * ce ne sont pas des données de la station mais les choix proposés dans les
 * formulaires tant que la station n'a pas défini les siens.
 */
const emptySettings: StationSettings = {
  name: '',
  fuelPrices:    { SUPER: 0, DIESEL: 0, ESSENCE: 0, GASOIL: 0, GPL: 0 },
  fuelBuyPrices: { SUPER: 0, DIESEL: 0, ESSENCE: 0, GASOIL: 0, GPL: 0 },
  conversionTables: {},
  productCategories: ['Lubrifiants', 'Accessoires', 'Lavage', 'Magasin'],
  expenseCategories: ['Salaires', 'Entretien', 'Électricité', 'Eau', 'Loyer', 'Impôts', 'Divers'],
  productUnits: DEFAULT_PRODUCT_UNITS,
};

const initialState: AppState = {
  tanks: [], pumps: [], pumpNozzles: [], tracks: [], pompistes: [], brigadeChefs: [], brigades: [], brigadeAccountings: [],
  brigadeDecalageAlerts: [],
  tpeTransactions: [],
  clients: [], suppliers: [], products: [], expenses: [],
  bankAccounts: [], treasuryTransactions: [],
  deliveryNotes: [],
  fuelInvoices: [], fuelReceipts: [],
  purchases: [], fuelSales: [], shopSales: [], inventories: [], dailyReports: [],
  settings: emptySettings,
  users: [], permissionTemplates: [], toasts: [], activityLog: [],
  isRtl: false,
  gerants: [], magasinWorkers: [], productBrands: [], drivers: [],
  currentUserRole: 'admin',
  currentUserName: undefined,
  currentUserAvatarUrl: undefined,
  currentUserPermissions: undefined,
  isLoading: true,
  isSyncing: true,
  hydration: {},
};

// ─── Action Types ─────────────────────────────────────────────────────────────

type AppAction =
  | { type: 'SET_LOADING'; payload: boolean }
  | { type: 'HYDRATE'; payload: Partial<AppState> }
  | { type: 'SET_HYDRATION_STATUS'; payload: HydrationStatus }
  | { type: 'ADD_TANK'; payload: Tank }
  /**
   * `keepLevel` : la modification ne porte PAS sur le niveau (nom, seuil,
   * favori…). Le niveau en mémoire peut être en retard sur la base — une
   * brigade ou un achat vient peut-être de le bouger — et le réécrire en valeur
   * absolue effaçait ce mouvement : la brigade « ne retirait rien des cuves ».
   */
  | { type: 'UPDATE_TANK'; payload: Tank; keepLevel?: boolean }
  | { type: 'ADJUST_TANK_LEVELS'; payload: { tankId: string; deltaLiters: number }[] }
  | { type: 'DELETE_TANK'; payload: string }
  | { type: 'ADD_PUMP'; payload: Pump }
  | { type: 'UPDATE_PUMP'; payload: Pump }
  | { type: 'DELETE_PUMP'; payload: string }
  | { type: 'ADD_NOZZLE'; payload: PumpNozzle }
  | { type: 'UPDATE_NOZZLE'; payload: PumpNozzle }
  | { type: 'DELETE_NOZZLE'; payload: string }
  | { type: 'ADD_TRACK'; payload: Track }
  | { type: 'UPDATE_TRACK'; payload: Track }
  | { type: 'DELETE_TRACK'; payload: string }
  | { type: 'ADD_POMPISTE'; payload: Pompiste }
  | { type: 'UPDATE_POMPISTE'; payload: Pompiste }
  | { type: 'DELETE_POMPISTE'; payload: string }
  | { type: 'ADD_BRIGADE_CHEF'; payload: BrigadeChef }
  | { type: 'UPDATE_BRIGADE_CHEF'; payload: BrigadeChef }
  | { type: 'DELETE_BRIGADE_CHEF'; payload: string }
  | { type: 'ADD_CLIENT'; payload: Client }
  | { type: 'UPDATE_CLIENT'; payload: Client }
  | { type: 'DELETE_CLIENT'; payload: string }
  | { type: 'ADD_SUPPLIER'; payload: Supplier }
  | { type: 'UPDATE_SUPPLIER'; payload: Supplier }
  | { type: 'DELETE_SUPPLIER'; payload: string }
  | { type: 'ADD_PRODUCT'; payload: Product }
  | { type: 'UPDATE_PRODUCT'; payload: Product }
  | { type: 'DELETE_PRODUCT'; payload: string }
  | { type: 'ADD_DELIVERY_NOTE'; payload: DeliveryNote }
  | { type: 'UPDATE_DELIVERY_NOTE'; payload: DeliveryNote }
  | { type: 'DELETE_DELIVERY_NOTE'; payload: string }
  | { type: 'ADD_FUEL_INVOICE'; payload: FuelInvoice }
  | { type: 'UPDATE_FUEL_INVOICE'; payload: FuelInvoice }
  | { type: 'DELETE_FUEL_INVOICE'; payload: string }
  | { type: 'ADD_FUEL_RECEIPT'; payload: FuelReceipt }
  | { type: 'UPDATE_FUEL_RECEIPT'; payload: FuelReceipt }
  | { type: 'DELETE_FUEL_RECEIPT'; payload: string }
  | { type: 'ADD_PURCHASE'; payload: Purchase }
  | { type: 'UPDATE_PURCHASE'; payload: Purchase }
  | { type: 'DELETE_PURCHASE'; payload: string }
  | { type: 'ADD_INVENTORY'; payload: Inventory }
  | { type: 'UPDATE_INVENTORY'; payload: Inventory }
  | { type: 'DELETE_INVENTORY'; payload: string }
  | { type: 'ADD_EXPENSE'; payload: Expense }
  | { type: 'UPDATE_EXPENSE'; payload: Expense }
  | { type: 'DELETE_EXPENSE'; payload: string }
  | { type: 'ADD_BANK_ACCOUNT'; payload: BankAccount }
  | { type: 'UPDATE_BANK_ACCOUNT'; payload: BankAccount }
  | { type: 'DELETE_BANK_ACCOUNT'; payload: string }
  | { type: 'ADD_TREASURY_TX'; payload: TreasuryTransaction }
  | { type: 'UPDATE_TREASURY_TX'; payload: TreasuryTransaction }
  | { type: 'DELETE_TREASURY_TX'; payload: string }
  | { type: 'UPDATE_USER_PERMISSIONS'; payload: { userId: string; permissions: UserPermissions } }
  | { type: 'ADD_USER'; payload: User }
  | { type: 'UPDATE_USER'; payload: User }
  | { type: 'LOG_ACTIVITY'; payload: { userId: string; action: string; details: string } }
  | { type: 'SET_SETTINGS'; payload: StationSettings }
  | { type: 'ADD_BRIGADE'; payload: Brigade }
  | { type: 'ADD_DRIVER'; payload: Driver }
  | { type: 'DELETE_DRIVER'; payload: string }
  | { type: 'UPDATE_BRIGADE'; payload: Brigade }
  | { type: 'DELETE_BRIGADE'; payload: string }
  | { type: 'ADD_FUEL_SALE'; payload: FuelSale }
  | { type: 'UPDATE_FUEL_SALE'; payload: FuelSale }
  | { type: 'DELETE_FUEL_SALE'; payload: string }
  | { type: 'ADD_SHOP_SALE'; payload: ShopSale }
  | { type: 'UPDATE_SHOP_SALE'; payload: ShopSale }
  | { type: 'DELETE_SHOP_SALE'; payload: string }
  | { type: 'ADD_DAILY_REPORT'; payload: DailyReport }
  | { type: 'ADD_TOAST'; payload: { type: ToastType; message: string } }
  | { type: 'REMOVE_TOAST'; payload: string }
  | { type: 'TOGGLE_RTL' }
  | { type: 'ADD_GERANT'; payload: GerantWorker }
  | { type: 'UPDATE_GERANT'; payload: GerantWorker }
  | { type: 'DELETE_GERANT'; payload: string }
  | { type: 'ADD_MAGASIN_WORKER'; payload: MagasinWorker }
  | { type: 'UPDATE_MAGASIN_WORKER'; payload: MagasinWorker }
  | { type: 'DELETE_MAGASIN_WORKER'; payload: string }
  | { type: 'ADD_BRAND'; payload: ProductBrand }
  | { type: 'UPDATE_BRAND'; payload: ProductBrand }
  | { type: 'DELETE_BRAND'; payload: string }
  | { type: 'UPDATE_WORKER_ACOMPTE'; payload: { workerType: 'pompiste' | 'chef_brigade' | 'gerant' | 'magasin'; workerId: string; acompte: Acompte } }
  | { type: 'DELETE_WORKER_ACOMPTE'; payload: { workerType: 'pompiste' | 'chef_brigade' | 'gerant' | 'magasin'; workerId: string; acompteId: string } }
  | { type: 'UPDATE_WORKER_ABSENCE'; payload: { workerType: 'pompiste' | 'chef_brigade' | 'gerant' | 'magasin'; workerId: string; absence: Absence } }
  | { type: 'DELETE_WORKER_ABSENCE'; payload: { workerType: 'pompiste' | 'chef_brigade' | 'gerant' | 'magasin'; workerId: string; absenceId: string } }
  | { type: 'ADD_WORKER_PAYMENT'; payload: { workerType: 'pompiste' | 'chef_brigade' | 'gerant' | 'magasin'; workerId: string; payment: WorkerPaymentRecord } }
  | { type: 'DELETE_WORKER_PAYMENT'; payload: { workerType: 'pompiste' | 'chef_brigade' | 'gerant' | 'magasin'; workerId: string; paymentId: string } }
  | { type: 'ADD_SUPPLIER_APPOINTMENT'; payload: { supplierId: string; appointment: SupplierAppointment } }
  | { type: 'ADD_CLIENT_APPOINTMENT'; payload: { clientId: string; appointment: ClientAppointment } }
  | { type: 'ADD_SUPPLIER_PAYMENT'; payload: { supplierId: string; payment: SupplierDebtPayment } }
  | { type: 'ADD_CLIENT_PAYMENT'; payload: { clientId: string; payment: { id: string; date: string; type: 'PAYMENT' | 'RECHARGE' | 'SALE'; amount: number; mode?: string; receiptNumber?: string; receiptPhoto?: string; notes?: string } } }
  | { type: 'UPDATE_CLIENT_PAYMENT'; payload: { clientId: string; payment: { id: string; date: string; type: 'PAYMENT' | 'RECHARGE' | 'SALE'; amount: number; mode?: string; receiptNumber?: string; receiptPhoto?: string; notes?: string }; previousAmount: number } }
  | { type: 'DELETE_CLIENT_PAYMENT'; payload: { clientId: string; paymentId: string } }
  | { type: 'UPDATE_PRODUCT_STOCK'; payload: { productId: string; quantity: number; buyPrice?: number; sellPrice?: number } }
  | { type: 'SAVE_INVENTORY'; payload: Inventory }
  | { type: 'UPDATE_BRIGADE_STATUS'; payload: { brigadeId: string; isActive: boolean; status: string } }
  | { type: 'MARK_PAYMENT_PAID'; payload: { workerType: 'pompiste' | 'chef_brigade' | 'gerant' | 'magasin'; workerId: string; paymentId: string } }
  | { type: 'UPDATE_WORKER_PERMISSIONS'; payload: { workerType: 'pompiste' | 'chef_brigade' | 'gerant' | 'magasin'; workerId: string; permissions: UserPermissions } }
  | { type: 'SET_PERMISSION_TEMPLATES'; payload: PermissionTemplate[] }
  | { type: 'ADD_PERMISSION_TEMPLATE'; payload: PermissionTemplate }
  | { type: 'UPDATE_PERMISSION_TEMPLATE'; payload: PermissionTemplate }
  | { type: 'DELETE_PERMISSION_TEMPLATE'; payload: string }
  | { type: 'SET_CURRENT_USER'; payload: { role: AppUserRole; id?: string; name?: string; avatarUrl?: string; permissions?: UserPermissions; moduleWorker?: ModuleWorkerSession } }
  | { type: 'ADD_BRIGADE_ACCOUNTING'; payload: BrigadeAccounting }
  | { type: 'UPDATE_BRIGADE_ACCOUNTING'; payload: BrigadeAccounting }
  | { type: 'ADD_TPE_TRANSACTION'; payload: TpeTransaction }
  | { type: 'DELETE_TPE_TRANSACTION'; payload: string }
  | { type: 'SET_TPE_TRANSACTIONS'; payload: TpeTransaction[] }
  | { type: 'ADD_BRIGADE_DECALAGE_ALERT'; payload: BrigadeDecalageAlert }
  | { type: 'DISMISS_BRIGADE_DECALAGE_ALERT'; payload: string }
  | { type: 'DELETE_BRIGADE_DECALAGE_ALERTS_BY_BRIGADE'; payload: string }
  | { type: 'SET_BRIGADE_DECALAGE_ALERTS'; payload: BrigadeDecalageAlert[] }
  | { type: 'HYDRATE_TABLES' }
  | { type: 'RESTORE_STATE'; payload: AppState };

// ─── Reducer ──────────────────────────────────────────────────────────────────

function appReducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case 'SET_LOADING':
      return { ...state, isLoading: action.payload };
    case 'HYDRATE':
      return { ...state, ...action.payload, isLoading: false };

    // Fusionne les statuts par ressource sans écraser les autres : un échec de
    // lecture d'une table reste visible même quand une autre vient de réussir.
    case 'SET_HYDRATION_STATUS':
      return { ...state, hydration: { ...(state.hydration || {}), ...action.payload } };

    case 'HYDRATE_TABLES':
      return { ...state, isLoading: true };

    case 'SET_CURRENT_USER':
      return {
        ...state,
        currentUserRole: action.payload.role,
        currentUserId: action.payload.id,
        currentUserName: action.payload.name,
        currentUserAvatarUrl: action.payload.avatarUrl,
        currentUserPermissions:
          action.payload.permissions !== undefined
            ? action.payload.permissions
            : state.currentUserPermissions,
        currentModuleWorker:
          action.payload.moduleWorker !== undefined
            ? action.payload.moduleWorker
            : state.currentModuleWorker,
      };

    case 'ADD_TANK':    return { ...state, tanks: [...state.tanks, action.payload] };
    case 'UPDATE_TANK': return {
      ...state,
      tanks: state.tanks.map(t => t.id !== action.payload.id ? t
        : action.keepLevel ? { ...action.payload, current: t.current, degrees: t.degrees } : action.payload),
    };
    // Delta-based tank adjustment (livraisons). Applied against the LIVE state
    // (never a component snapshot) so successive rollback/apply pairs compose
    // correctly. `degrees` is re-derived so gauge-based displays follow.
    case 'ADJUST_TANK_LEVELS': {
      const deltas: Record<string, number> = {};
      action.payload.forEach(d => { if (d.tankId) deltas[d.tankId] = (deltas[d.tankId] || 0) + (d.deltaLiters || 0); });
      return {
        ...state,
        tanks: state.tanks.map(t => {
          const delta = deltas[t.id];
          if (!delta) return t;
          const newLiters = Math.max(0, (t.current || 0) + delta);
          if (t.type === 'GPL') {
            const percent = t.capacity > 0 ? (newLiters / t.capacity) * 100 : t.degrees;
            return { ...t, current: newLiters, degrees: Math.max(0, Math.min(100, percent)) };
          }
          const curve = state.settings.conversionTables?.[t.id] || [];
          if (curve.length > 0) return { ...t, current: newLiters, degrees: degreesFromLiters(curve, newLiters) };
          return { ...t, current: newLiters };
        }),
      };
    }
    case 'DELETE_TANK': return { ...state, tanks: state.tanks.filter(t => t.id !== action.payload) };

    case 'ADD_PUMP':    return { ...state, pumps: [...state.pumps, action.payload] };
    case 'UPDATE_PUMP': return { ...state, pumps: state.pumps.map(p => p.id === action.payload.id ? action.payload : p) };
    case 'DELETE_PUMP': return { ...state, pumps: state.pumps.filter(p => p.id !== action.payload) };

    case 'ADD_NOZZLE':    return { ...state, pumpNozzles: [...(state.pumpNozzles || []), action.payload] };
    case 'UPDATE_NOZZLE': return { ...state, pumpNozzles: (state.pumpNozzles || []).map(n => n.id === action.payload.id ? action.payload : n) };
    case 'DELETE_NOZZLE': return { ...state, pumpNozzles: (state.pumpNozzles || []).filter(n => n.id !== action.payload) };

    case 'SET_PERMISSION_TEMPLATES': return { ...state, permissionTemplates: action.payload };
    case 'ADD_PERMISSION_TEMPLATE':  return { ...state, permissionTemplates: [...state.permissionTemplates, action.payload] };
    case 'UPDATE_PERMISSION_TEMPLATE': return { ...state, permissionTemplates: state.permissionTemplates.map(t => t.id === action.payload.id ? action.payload : t) };
    case 'DELETE_PERMISSION_TEMPLATE': return { ...state, permissionTemplates: state.permissionTemplates.filter(t => t.id !== action.payload) };

    case 'ADD_TRACK':    return { ...state, tracks: [...state.tracks, action.payload] };
    case 'UPDATE_TRACK': return { ...state, tracks: state.tracks.map(t => t.id === action.payload.id ? action.payload : t) };
    case 'DELETE_TRACK': return { ...state, tracks: state.tracks.filter(t => t.id !== action.payload) };

    case 'ADD_POMPISTE':    return { ...state, pompistes: [...state.pompistes, action.payload] };
    case 'UPDATE_POMPISTE': return { ...state, pompistes: state.pompistes.map(p => p.id === action.payload.id ? action.payload : p) };
    case 'DELETE_POMPISTE': return { ...state, pompistes: state.pompistes.filter(p => p.id !== action.payload) };

    case 'ADD_BRIGADE_CHEF':    return { ...state, brigadeChefs: [...state.brigadeChefs, action.payload] };
    case 'UPDATE_BRIGADE_CHEF': return { ...state, brigadeChefs: state.brigadeChefs.map(b => b.id === action.payload.id ? action.payload : b) };
    case 'DELETE_BRIGADE_CHEF': return { ...state, brigadeChefs: state.brigadeChefs.filter(b => b.id !== action.payload) };

    case 'ADD_CLIENT':    return { ...state, clients: [...state.clients, action.payload] };
    case 'UPDATE_CLIENT': return { ...state, clients: state.clients.map(c => c.id === action.payload.id ? action.payload : c) };
    case 'DELETE_CLIENT': return { ...state, clients: state.clients.filter(c => c.id !== action.payload) };

    case 'ADD_SUPPLIER':    return { ...state, suppliers: [...state.suppliers, action.payload] };
    case 'UPDATE_SUPPLIER': return { ...state, suppliers: state.suppliers.map(s => s.id === action.payload.id ? action.payload : s) };
    case 'DELETE_SUPPLIER': return { ...state, suppliers: state.suppliers.filter(s => s.id !== action.payload) };

    case 'ADD_PRODUCT':    return { ...state, products: [...state.products, action.payload] };
    case 'UPDATE_PRODUCT': return { ...state, products: state.products.map(p => p.id === action.payload.id ? action.payload : p) };
    case 'DELETE_PRODUCT': return { ...state, products: state.products.filter(p => p.id !== action.payload) };

    case 'ADD_DELIVERY_NOTE':    return { ...state, deliveryNotes: [...state.deliveryNotes, action.payload] };
    case 'UPDATE_DELIVERY_NOTE': return { ...state, deliveryNotes: state.deliveryNotes.map(d => d.id === action.payload.id ? action.payload : d) };
    case 'DELETE_DELIVERY_NOTE': return { ...state, deliveryNotes: state.deliveryNotes.filter(d => d.id !== action.payload) };

    case 'ADD_FUEL_INVOICE':    return { ...state, fuelInvoices: [...state.fuelInvoices, action.payload] };
    case 'UPDATE_FUEL_INVOICE': return { ...state, fuelInvoices: state.fuelInvoices.map(f => f.id === action.payload.id ? action.payload : f) };
    case 'DELETE_FUEL_INVOICE': return { ...state, fuelInvoices: state.fuelInvoices.filter(f => f.id !== action.payload) };
    case 'ADD_FUEL_RECEIPT':    return { ...state, fuelReceipts: [...state.fuelReceipts, action.payload] };
    case 'UPDATE_FUEL_RECEIPT': return { ...state, fuelReceipts: state.fuelReceipts.map(r => r.id === action.payload.id ? action.payload : r) };
    case 'DELETE_FUEL_RECEIPT': return { ...state, fuelReceipts: state.fuelReceipts.filter(r => r.id !== action.payload) };

    case 'ADD_PURCHASE':    return { ...state, purchases: [...state.purchases, action.payload] };
    case 'UPDATE_PURCHASE': return { ...state, purchases: state.purchases.map(p => p.id === action.payload.id ? action.payload : p) };
    case 'DELETE_PURCHASE': return { ...state, purchases: state.purchases.filter(p => p.id !== action.payload) };

    case 'ADD_INVENTORY':    return { ...state, inventories: [...state.inventories, action.payload] };
    case 'UPDATE_INVENTORY': return { ...state, inventories: state.inventories.map(i => i.id === action.payload.id ? action.payload : i) };
    case 'DELETE_INVENTORY': return { ...state, inventories: state.inventories.filter(i => i.id !== action.payload) };

    case 'ADD_EXPENSE':    return { ...state, expenses: [...state.expenses, action.payload] };
    case 'UPDATE_EXPENSE': return { ...state, expenses: state.expenses.map(e => e.id === action.payload.id ? action.payload : e) };
    case 'DELETE_EXPENSE': return { ...state, expenses: state.expenses.filter(e => e.id !== action.payload) };

    // ── Treasury: bank accounts & money ledger ────────────────────────────
    // A bank account's `balance` is never edited directly by a movement: it is
    // recomputed from `initialBalance` + every ledger line touching it, so the
    // cards, the history and the accounting can never disagree.
    case 'ADD_BANK_ACCOUNT':
      return { ...state, bankAccounts: [...state.bankAccounts, action.payload] };
    case 'UPDATE_BANK_ACCOUNT':
      return { ...state, bankAccounts: state.bankAccounts.map(b => b.id === action.payload.id ? action.payload : b) };
    case 'DELETE_BANK_ACCOUNT':
      return {
        ...state,
        bankAccounts: state.bankAccounts.filter(b => b.id !== action.payload),
        treasuryTransactions: state.treasuryTransactions.filter(
          t => t.accountFrom !== action.payload && t.accountTo !== action.payload),
      };
    case 'ADD_TREASURY_TX':
      return { ...state, treasuryTransactions: [action.payload, ...state.treasuryTransactions] };
    case 'UPDATE_TREASURY_TX':
      return { ...state, treasuryTransactions: state.treasuryTransactions.map(t => t.id === action.payload.id ? action.payload : t) };
    case 'DELETE_TREASURY_TX':
      return { ...state, treasuryTransactions: state.treasuryTransactions.filter(t => t.id !== action.payload) };

    case 'ADD_USER':    return { ...state, users: [...state.users, action.payload] };
    case 'UPDATE_USER': return { ...state, users: state.users.map(u => u.id === action.payload.id ? action.payload : u) };
    case 'UPDATE_USER_PERMISSIONS':
      return { ...state, users: state.users.map(u => u.id === action.payload.userId ? { ...u, permissions: action.payload.permissions } : u) };

    case 'LOG_ACTIVITY': {
      const newLog = { id: `LOG-${Date.now()}`, timestamp: new Date().toISOString(), ...action.payload };
      return { ...state, activityLog: [newLog, ...state.activityLog].slice(0, 500) };
    }

    case 'SET_SETTINGS': return { ...state, settings: action.payload };

    case 'RESTORE_STATE': return action.payload;

    case 'ADD_BRIGADE':    return { ...state, brigades: [...state.brigades, action.payload] };
    case 'UPDATE_BRIGADE': return { ...state, brigades: state.brigades.map(b => b.id === action.payload.id ? action.payload : b) };
    case 'DELETE_BRIGADE':
      return {
        ...state,
        brigades: state.brigades.filter(b => b.id !== action.payload),
        brigadeDecalageAlerts: (state.brigadeDecalageAlerts || []).filter(a => a.brigadeId !== action.payload),
        brigadeAccountings: (state.brigadeAccountings || []).filter(a => a.brigadeId !== action.payload),
        fuelSales: (state.fuelSales || []).filter(s => s.brigadeId !== action.payload),
        // L'argent d'une brigade supprimée s'en va avec elle : ses espèces et ses
        // encaissements TPE / TAG. Ils restaient au grand livre, et la caisse
        // comme les comptes bancaires gardaient indéfiniment la recette d'une
        // brigade dont plus aucune pièce n'existait.
        treasuryTransactions: (state.treasuryTransactions || []).filter(
          t => !(t.refType === 'brigade' && t.refId === action.payload)),
        // Les dépenses justifiées sur cette brigade n'ont plus de pièce : elles
        // s'en vont avec elle, sans quoi l'écran Dépenses garderait une charge
        // rattachée à une brigade qui n'existe plus.
        expenses: (state.expenses || []).filter(e => e.brigadeId !== action.payload),
      };

    case 'ADD_FUEL_SALE':    return { ...state, fuelSales: [...state.fuelSales, action.payload] };
    case 'UPDATE_FUEL_SALE': return { ...state, fuelSales: state.fuelSales.map(s => s.id === action.payload.id ? action.payload : s) };
    case 'DELETE_FUEL_SALE': return { ...state, fuelSales: state.fuelSales.filter(s => s.id !== action.payload) };

    case 'ADD_SHOP_SALE':    return { ...state, shopSales: [...state.shopSales, action.payload] };
    case 'UPDATE_SHOP_SALE': return { ...state, shopSales: state.shopSales.map(s => s.id === action.payload.id ? action.payload : s) };
    case 'DELETE_SHOP_SALE': return { ...state, shopSales: state.shopSales.filter(s => s.id !== action.payload) };

    case 'ADD_DAILY_REPORT': return { ...state, dailyReports: [...state.dailyReports, action.payload] };

    case 'ADD_TOAST': {
      const id = `toast-${Date.now()}`;
      return { ...state, toasts: [...state.toasts, { id, type: action.payload.type, message: action.payload.message }] };
    }
    case 'REMOVE_TOAST':
      return { ...state, toasts: state.toasts.filter(t => t.id !== action.payload) };

    case 'TOGGLE_RTL': return { ...state, isRtl: !state.isRtl };

    case 'ADD_GERANT':    return { ...state, gerants: [...state.gerants, action.payload] };
    case 'UPDATE_GERANT': return { ...state, gerants: state.gerants.map(g => g.id === action.payload.id ? action.payload : g) };
    case 'DELETE_GERANT': return { ...state, gerants: state.gerants.filter(g => g.id !== action.payload) };

    case 'ADD_MAGASIN_WORKER':    return { ...state, magasinWorkers: [...state.magasinWorkers, action.payload] };
    case 'UPDATE_MAGASIN_WORKER': return { ...state, magasinWorkers: state.magasinWorkers.map(m => m.id === action.payload.id ? action.payload : m) };
    case 'DELETE_MAGASIN_WORKER': return { ...state, magasinWorkers: state.magasinWorkers.filter(m => m.id !== action.payload) };

    case 'ADD_BRAND':    return { ...state, productBrands: [...state.productBrands, action.payload] };
    case 'UPDATE_BRAND': return { ...state, productBrands: state.productBrands.map(b => b.id === action.payload.id ? action.payload : b) };
    case 'DELETE_BRAND': return { ...state, productBrands: state.productBrands.filter(b => b.id !== action.payload) };

    case 'ADD_DRIVER': return { ...state, drivers: [...(state.drivers || []), action.payload] };
    case 'DELETE_DRIVER': return { ...state, drivers: (state.drivers || []).filter(d => d.id !== action.payload) };

    case 'UPDATE_WORKER_ACOMPTE': {
      const { workerType, workerId, acompte } = action.payload;
      const updateList = (list: any[]) => list.map(item => {
        if (item.id !== workerId) return item;
        const exists = (item.acomptes || []).some((a: any) => a.id === acompte.id);
        const acomptes = exists
          ? (item.acomptes || []).map((a: any) => a.id === acompte.id ? acompte : a)
          : [...(item.acomptes || []), acompte];
        return { ...item, acomptes };
      });
      if (workerType === 'pompiste') return { ...state, pompistes: updateList(state.pompistes) };
      if (workerType === 'chef_brigade') return { ...state, brigadeChefs: updateList(state.brigadeChefs) };
      if (workerType === 'gerant') return { ...state, gerants: updateList(state.gerants) };
      return { ...state, magasinWorkers: updateList(state.magasinWorkers) };
    }

    case 'UPDATE_WORKER_ABSENCE': {
      const { workerType, workerId, absence } = action.payload;
      const updateList = (list: any[]) => list.map(item => {
        if (item.id !== workerId) return item;
        const exists = (item.absences || []).some((a: any) => a.id === absence.id);
        const absences = exists
          ? (item.absences || []).map((a: any) => a.id === absence.id ? absence : a)
          : [...(item.absences || []), absence];
        return { ...item, absences };
      });
      if (workerType === 'pompiste') return { ...state, pompistes: updateList(state.pompistes) };
      if (workerType === 'chef_brigade') return { ...state, brigadeChefs: updateList(state.brigadeChefs) };
      if (workerType === 'gerant') return { ...state, gerants: updateList(state.gerants) };
      return { ...state, magasinWorkers: updateList(state.magasinWorkers) };
    }

    case 'ADD_WORKER_PAYMENT': {
      const { workerType, workerId, payment } = action.payload;
      const updateList = (list: any[]) => list.map(item => {
        if (item.id !== workerId) return item;
        const exists = (item.paymentRecord || []).some((p: any) => p.id === payment.id);
        const paymentRecord = exists
          ? (item.paymentRecord || []).map((p: any) => p.id === payment.id ? payment : p)
          : [...(item.paymentRecord || []), payment];
        return { ...item, paymentRecord };
      });
      if (workerType === 'pompiste') return { ...state, pompistes: updateList(state.pompistes) };
      if (workerType === 'chef_brigade') return { ...state, brigadeChefs: updateList(state.brigadeChefs) };
      if (workerType === 'gerant') return { ...state, gerants: updateList(state.gerants) };
      return { ...state, magasinWorkers: updateList(state.magasinWorkers) };
    }

    case 'DELETE_WORKER_ACOMPTE': {
      const { workerType, workerId, acompteId } = action.payload;
      const updateList = (list: any[]) => list.map(item => item.id !== workerId ? item
        : { ...item, acomptes: (item.acomptes || []).filter((a: any) => a.id !== acompteId) });
      if (workerType === 'pompiste') return { ...state, pompistes: updateList(state.pompistes) };
      if (workerType === 'chef_brigade') return { ...state, brigadeChefs: updateList(state.brigadeChefs) };
      if (workerType === 'gerant') return { ...state, gerants: updateList(state.gerants) };
      return { ...state, magasinWorkers: updateList(state.magasinWorkers) };
    }

    case 'DELETE_WORKER_ABSENCE': {
      const { workerType, workerId, absenceId } = action.payload;
      const updateList = (list: any[]) => list.map(item => item.id !== workerId ? item
        : { ...item, absences: (item.absences || []).filter((a: any) => a.id !== absenceId) });
      if (workerType === 'pompiste') return { ...state, pompistes: updateList(state.pompistes) };
      if (workerType === 'chef_brigade') return { ...state, brigadeChefs: updateList(state.brigadeChefs) };
      if (workerType === 'gerant') return { ...state, gerants: updateList(state.gerants) };
      return { ...state, magasinWorkers: updateList(state.magasinWorkers) };
    }

    case 'DELETE_WORKER_PAYMENT': {
      const { workerType, workerId, paymentId } = action.payload;
      const updateList = (list: any[]) => list.map(item => item.id !== workerId ? item
        : { ...item, paymentRecord: (item.paymentRecord || []).filter((p: any) => p.id !== paymentId) });
      if (workerType === 'pompiste') return { ...state, pompistes: updateList(state.pompistes) };
      if (workerType === 'chef_brigade') return { ...state, brigadeChefs: updateList(state.brigadeChefs) };
      if (workerType === 'gerant') return { ...state, gerants: updateList(state.gerants) };
      return { ...state, magasinWorkers: updateList(state.magasinWorkers) };
    }

    case 'ADD_SUPPLIER_APPOINTMENT':
      return { ...state, suppliers: state.suppliers.map(s => s.id === action.payload.supplierId ? { ...s, appointments: [...(s.appointments || []), action.payload.appointment] } : s) };

    case 'ADD_CLIENT_APPOINTMENT':
      return { ...state, clients: state.clients.map(c => c.id === action.payload.clientId ? { ...c, appointments: [...(c.appointments || []), action.payload.appointment] } : c) };

    case 'ADD_SUPPLIER_PAYMENT':
      return { ...state, suppliers: state.suppliers.map(s => s.id === action.payload.supplierId ? { ...s, balance: Math.max(0, s.balance - action.payload.payment.amount), debtPayments: [...(s.debtPayments || []), action.payload.payment] } : s) };

    case 'ADD_CLIENT_PAYMENT':
      return { ...state, clients: state.clients.map(c => {
        if (c.id !== action.payload.clientId) return c;
        let updatedBalance = c.balance;
        let updatedAdvance = c.advanceBalance ?? c.balance;
        let updatedDebt = c.debt;
        if (action.payload.payment.type === 'PAYMENT') updatedDebt = Math.max(0, c.debt - action.payload.payment.amount);
        else if (action.payload.payment.type === 'RECHARGE') {
          // L'avance vivait dans DEUX colonnes qui ne se parlaient pas : la
          // recharge créditait `balance`, la consommation d'un bon débitait
          // `advanceBalance`. Un client pouvait donc afficher une avance pleine
          // et un solde consommé en même temps. Les deux bougent ensemble.
          updatedBalance = c.balance + action.payload.payment.amount;
          updatedAdvance = updatedAdvance + action.payload.payment.amount;
        }
        return {
          ...c,
          balance: updatedBalance,
          advanceBalance: updatedAdvance,
          debt: updatedDebt,
          transactionHistory: [...(c.transactionHistory || []), action.payload.payment as any],
        };
      }) };

    /**
     * ─── Corriger un mouvement du compte client ────────────────────────────
     *
     * Un règlement se saisit vite et mal : mauvais montant, mauvaise date,
     * mauvais mode. Il n'existait aucun moyen de le reprendre — il fallait
     * créer un second mouvement en sens inverse, que l'historique montrait
     * ensuite comme deux opérations là où il n'y en avait qu'une.
     *
     * Le compteur de la fiche suit la CORRECTION, pas le nouveau montant : une
     * dette de 5 000 réglée par erreur de 3 000 au lieu de 2 000 remonte de
     * 1 000 quand on rectifie, elle ne repart pas de zéro.
     */
    case 'UPDATE_CLIENT_PAYMENT': {
      const { clientId, payment, previousAmount } = action.payload;
      const delta = (payment.amount || 0) - (previousAmount || 0);
      return { ...state, clients: state.clients.map(c => {
        if (c.id !== clientId) return c;
        const advance = c.advanceBalance ?? c.balance;
        const patch = payment.type === 'PAYMENT'
          ? { debt: Math.max(0, c.debt - delta) }
          : payment.type === 'RECHARGE'
            ? { balance: c.balance + delta, advanceBalance: advance + delta }
            : {};
        return {
          ...c, ...patch,
          transactionHistory: (c.transactionHistory || []).map(t => t.id === payment.id ? { ...t, ...payment } as any : t),
        };
      }) };
    }

    case 'DELETE_CLIENT_PAYMENT': {
      const { clientId, paymentId } = action.payload;
      return { ...state, clients: state.clients.map(c => {
        if (c.id !== clientId) return c;
        const tx = (c.transactionHistory || []).find(t => t.id === paymentId);
        const amount = Number(tx?.amount) || 0;
        const advance = c.advanceBalance ?? c.balance;
        // Supprimer un règlement REND la dette qu'il avait effacée ; supprimer
        // une recharge reprend l'avance qu'elle avait créditée.
        const patch = tx?.type === 'PAYMENT'
          ? { debt: c.debt + amount }
          : tx?.type === 'RECHARGE'
            ? { balance: Math.max(0, c.balance - amount), advanceBalance: Math.max(0, advance - amount) }
            : {};
        return {
          ...c, ...patch,
          transactionHistory: (c.transactionHistory || []).filter(t => t.id !== paymentId),
        };
      }) };
    }

    case 'UPDATE_PRODUCT_STOCK':
      return { ...state, products: state.products.map(p => p.id === action.payload.productId ? { ...p, stock: p.stock + action.payload.quantity, buyPrice: action.payload.buyPrice ?? p.buyPrice, sellingPrice: action.payload.sellPrice ?? p.sellingPrice } : p) };

    case 'SAVE_INVENTORY':
      return { ...state, inventories: [...state.inventories, action.payload] };

    case 'UPDATE_BRIGADE_STATUS':
      return { ...state, brigades: state.brigades.map(b => b.id === action.payload.brigadeId ? { ...b, isActive: action.payload.isActive, status: action.payload.status as any } : b) };

    case 'ADD_BRIGADE_ACCOUNTING':    return { ...state, brigadeAccountings: [...state.brigadeAccountings, action.payload] };
    case 'UPDATE_BRIGADE_ACCOUNTING': return { ...state, brigadeAccountings: state.brigadeAccountings.map(a => a.id === action.payload.id ? action.payload : a) };

    case 'ADD_TPE_TRANSACTION':
      return { ...state, tpeTransactions: [...(state.tpeTransactions || []), action.payload] };
    case 'DELETE_TPE_TRANSACTION':
      return { ...state, tpeTransactions: (state.tpeTransactions || []).filter(t => t.id !== action.payload) };
    case 'SET_TPE_TRANSACTIONS':
      return { ...state, tpeTransactions: action.payload };

    case 'ADD_BRIGADE_DECALAGE_ALERT':
      return { ...state, brigadeDecalageAlerts: [action.payload, ...(state.brigadeDecalageAlerts || [])] };
    case 'DISMISS_BRIGADE_DECALAGE_ALERT':
      return { ...state, brigadeDecalageAlerts: (state.brigadeDecalageAlerts || []).map(a => a.id === action.payload ? { ...a, isDismissed: true } : a) };
    case 'DELETE_BRIGADE_DECALAGE_ALERTS_BY_BRIGADE':
      return { ...state, brigadeDecalageAlerts: (state.brigadeDecalageAlerts || []).filter(a => a.brigadeId !== action.payload) };
    case 'SET_BRIGADE_DECALAGE_ALERTS':
      return { ...state, brigadeDecalageAlerts: action.payload };

    case 'MARK_PAYMENT_PAID': {
      const { workerType, workerId, paymentId } = action.payload;
      const upd = (rec: any[]) => rec.map(p => p.id === paymentId ? { ...p, isPaid: true } : p);
      if (workerType === 'pompiste')       return { ...state, pompistes:      state.pompistes.map(p => p.id === workerId ? { ...p, paymentRecord: upd(p.paymentRecord || []) } : p) };
      if (workerType === 'chef_brigade')   return { ...state, brigadeChefs:   state.brigadeChefs.map(c => c.id === workerId ? { ...c, paymentRecord: upd(c.paymentRecord || []) } : c) };
      if (workerType === 'gerant')         return { ...state, gerants:        state.gerants.map(g => g.id === workerId ? { ...g, paymentRecord: upd(g.paymentRecord || []) } : g) };
      return { ...state, magasinWorkers: state.magasinWorkers.map(m => m.id === workerId ? { ...m, paymentRecord: upd(m.paymentRecord || []) } : m) };
    }

    case 'UPDATE_WORKER_PERMISSIONS': {
      const { workerType, workerId, permissions } = action.payload;
      if (workerType === 'pompiste')       return { ...state, pompistes:      state.pompistes.map(p => p.id === workerId ? { ...p, permissions } : p) };
      if (workerType === 'chef_brigade')   return { ...state, brigadeChefs:   state.brigadeChefs.map(c => c.id === workerId ? { ...c, permissions } : c) };
      if (workerType === 'gerant')         return { ...state, gerants:        state.gerants.map(g => g.id === workerId ? { ...g, permissions } : g) };
      return { ...state, magasinWorkers: state.magasinWorkers.map(m => m.id === workerId ? { ...m, permissions } : m) };
    }

    default: return state;
  }
}

// ─── Supabase row → AppContext model mappers ──────────────────────────────────

function mapTank(r: any): Tank {
  return { id: r.id, name: r.name, type: r.type, capacity: +r.capacity, current: +r.current, degrees: +r.degrees, alertThreshold: +r.alert_threshold, notes: r.notes, isFavorite: !!r.is_favorite };
}
function mapPump(r: any): Pump {
  return { id: r.id, number: r.number, name: r.name, tankId: r.tank_id, trackId: r.track_id, type: r.type, lastIndex: +r.last_index, status: r.status, currentBrigadeStartIndex: r.current_brigade_start_index ? +r.current_brigade_start_index : undefined, createdAt: r.created_at ?? undefined };
}
function mapTrack(r: any): Track { return { id: r.id, name: r.name }; }
function mapPermissionTemplate(r: any): PermissionTemplate {
  return { id: r.id, name: r.name, role: r.role, permissions: (r.permissions ?? {}) as UserPermissions };
}
function mapDriver(r: any): Driver {
  return {
    id: r.id,
    name: r.name,
    status: r.status,
    phone: r.phone,
    email: r.email,
    address: r.address,
  };
}
function mapSupplier(r: any): Supplier {
  return { id: r.id, ref: r.ref, name: r.name, contact: r.contact, phone: r.phone, email: r.email, address: r.address, balance: +r.balance, totalPurchases: +r.total_purchases, nif: r.nif, nis: r.nis, article: r.article, rc: r.rc, type: r.type, appointments: [], debtPayments: [] };
}
function mapClient(r: any): Client {
  return { id: r.id, name: r.name, phone: r.phone, cin: r.cin, email: r.email, address: r.address, contactPerson: r.contact_person, balance: +r.balance, debt: +r.debt, creditLimit: +r.credit_limit, paymentDelay: +r.payment_delay, type: r.type, paymentMode: r.payment_mode, nif: r.nif, nis: r.nis, article: r.article, rc: r.rc, advanceBalance: +(r.advance_balance ?? 0), openingDebt: +(r.opening_debt ?? 0), openingAdvance: +(r.opening_advance ?? 0), openingDate: r.opening_date ?? undefined, openingNotes: r.opening_notes ?? undefined, createdAt: r.created_at ?? undefined, appointments: [], transactionHistory: [] };
}
function mapProduct(r: any): Product {
  return { id: r.id, ref: r.ref, name: r.name, category: r.category, buyPrice: +r.buy_price, sellingPrice: +r.selling_price, stock: +r.stock, minStock: +r.min_stock, barcode: r.barcode, image: r.image_url, imageUrl: r.image_url, unit: r.unit, brand: r.brand, brandId: r.brand_id, lastSellingPrice: r.last_selling_price ? +r.last_selling_price : undefined, tvaRate: +(r.tva_rate ?? 0), sellByDetails: r.sell_by_details ?? false, detailCapacity: r.detail_capacity ? +r.detail_capacity : undefined, detailUnit: r.detail_unit };
}
function mapBrand(r: any): ProductBrand { return { id: r.id, name: r.name }; }
function mapPompiste(r: any): Pompiste {
  return { id: r.id, name: r.name, phone: r.phone, email: r.email, cin: r.cin, address: r.address, photo: r.photo_url, photoUrl: r.photo_url, status: r.status, trackId: r.track_id, chefId: r.chef_id, baseSalary: +r.base_salary, salaryType: r.salary_type ?? undefined, workDays: r.work_days ?? undefined, cnasDate: r.cnas_date ?? undefined, hasAccess: r.has_access, username: r.username, authUserId: r.auth_user_id ?? undefined, permissions: r.permissions || {}, hireDate: r.hire_date, paymentRecord: [], acomptes: [], absences: [], decalageHistory: [] };
}
function mapBrigadeChef(r: any): BrigadeChef {
  return { id: r.id, name: r.name, phone: r.phone, email: r.email, cin: r.cin, address: r.address, photo: r.photo_url, photoUrl: r.photo_url, status: r.status, baseSalary: +r.base_salary, hasAccess: r.has_access, username: r.username, authUserId: r.auth_user_id ?? undefined, permissions: r.permissions || {}, hireDate: r.hire_date, pompisteIds: [], paymentRecord: [], acomptes: [], absences: [], decalageHistory: [] };
}
function mapGerant(r: any): GerantWorker {
  return { id: r.id, name: r.name, phone: r.phone, email: r.email, cin: r.cin, address: r.address, photo: r.photo_url, photoUrl: r.photo_url, status: r.status, baseSalary: +r.base_salary, salaryType: r.salary_type ?? undefined, workDays: r.work_days ?? undefined, cnasDate: r.cnas_date ?? undefined, hasAccess: r.has_access, username: r.username, authUserId: r.auth_user_id ?? undefined, permissions: r.permissions || {}, hireDate: r.hire_date, paymentRecord: [], acomptes: [], absences: [] };
}
function mapMagasinWorker(r: any): MagasinWorker {
  return { id: r.id, name: r.name, phone: r.phone, email: r.email, cin: r.cin, address: r.address, photo: r.photo_url, photoUrl: r.photo_url, status: r.status, baseSalary: +r.base_salary, salaryType: r.salary_type ?? undefined, workDays: r.work_days ?? undefined, cnasDate: r.cnas_date ?? undefined, hasAccess: r.has_access, username: r.username, authUserId: r.auth_user_id ?? undefined, permissions: r.permissions || {}, hireDate: r.hire_date, paymentRecord: [], acomptes: [], absences: [] };
}
function mapBrigade(r: any): Brigade {
  return { id: r.id, createdAt: r.created_at ?? undefined, date: r.date, shift: r.shift, chefId: r.chef_id, status: r.status, startTimestamp: r.start_timestamp, endTimestamp: r.end_timestamp, startTime: r.start_time, endTime: r.end_time, startDatetime: r.start_datetime, endDatetime: r.end_datetime, isActive: r.is_active, notes: r.notes, printedAt: r.printed_at, pompisteIds: [], startIndices: r.start_indices || {}, endIndices: r.end_indices || {}, startTankLevels: r.start_tank_levels || {}, endTankLevels: r.end_tank_levels || {}, pompisteData: r.pompiste_data || {}, pompisteAssignments: r.pompiste_assignments || [], startNozzleIndices: r.start_nozzle_indices || {}, endNozzleIndices: r.end_nozzle_indices || {}, activeNozzleIds: r.active_nozzle_ids || [], canReactivate: r.can_reactivate ?? false, pompistePumpAssignments: r.pompiste_pump_assignments || [], versements: r.versements || [] };
}
function mapBrigadeAccounting(r: any): BrigadeAccounting {
  return {
    id: r.id, brigadeId: r.brigade_id, totalDue: +r.total_due || 0, cashReceived: +r.cash_received || 0,
    rest: +r.rest || 0, tankSummary: r.tank_summary || [], nozzleSummary: r.nozzle_summary || [],
    decalageSummary: r.decalage_summary || {}, cuveVerifications: r.cuve_verifications || {},
    nozzleVerifications: r.nozzle_verifications || {}, restAssignedWorkerType: r.rest_assigned_worker_type,
    restAssignedWorkerId: r.rest_assigned_worker_id, restAssignedAmount: +r.rest_assigned_amount || 0,
    status: r.status || 'draft', createdBy: r.created_by, justifications: [],
    pompisteSummary: r.pompiste_summary || {},
  };
}
/**
 * Range des lignes par clé, en UN passage.
 *
 * Les fusions parent/enfant du chargement faisaient `parents.map(p =>
 * enfants.filter(e => e.parent === p.id))` : pour 5 000 ventes et 20 000
 * articles, cent millions de comparaisons — plusieurs secondes de calcul où un
 * téléphone reste figé sur « Chargement des données ». Un index par clé ramène
 * chaque fusion à un seul passage.
 */
function groupBy<T>(rows: T[] | null | undefined, key: (r: T) => unknown): Map<unknown, T[]> {
  const m = new Map<unknown, T[]>();
  for (const r of rows || []) {
    const k = key(r);
    const list = m.get(k);
    if (list) list.push(r); else m.set(k, [r]);
  }
  return m;
}
const EMPTY: any[] = [];

/**
 * `rows.filter(r => r[field] === key)`, mais en UN passage par tableau : l'index
 * est construit au premier appel puis réutilisé pour tous les parents suivants.
 */
const rowIndexes = new WeakMap<object, Map<string, Map<unknown, any[]>>>();
function rowsWhere(rows: any[] | null | undefined, field: string, key: unknown): any[] {
  if (!rows) return EMPTY;
  let byField = rowIndexes.get(rows);
  if (!byField) { byField = new Map(); rowIndexes.set(rows, byField); }
  let index = byField.get(field);
  if (!index) { index = groupBy(rows, r => r?.[field]); byField.set(field, index); }
  return index.get(key) || EMPTY;
}

/** Load every brigade accounting with its justifications attached. Shared by the
 *  initial hydration (Phase 2) and the realtime `brigades` refetch so both paths
 *  always produce identical, complete accounting data (espèces reçues, TPE/Tags,
 *  décalages par pompiste). Previously accountings were only loaded on realtime
 *  events, so a freshly-loaded Fiche Journalière could miss this data. */
/**
 * Démarrage groupé (voir `supabase/optimizations/bootstrap_slices.sql`).
 *
 * `app_bootstrap_phase1` renvoie d'un seul coup les 16 petites tables de
 * référence (31 ko, mesuré à 274 ms) : elle reste UNE requête, c'est le gros
 * gain sur réseau lent et elle n'a jamais posé de problème.
 *
 * La phase 2, elle, passe en TRANCHES — voir `PHASE2_SLICES` ci-dessous pour
 * la raison chiffrée. Les lignes restent IDENTIQUES à un `select *` (colonnes
 * snake_case) : le mapping d'hydratation ne change pas d'une ligne. Si la
 * fonction manque (code de signature absent), on renvoie `null` et
 * l'appelant retombe sur les lectures table par table — rien ne casse.
 */
async function fetchBootstrapBundle(phase: 1 | 2): Promise<Record<string, any> | null> {
  if (phase === 2) return fetchPhase2Slices();
  const { data, error } = await supabase.rpc('app_bootstrap_phase1');
  if (error) {
    if (missingRpc(error)) return null;
    throw new Error(`app_bootstrap_phase1: ${error.message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('app_bootstrap_phase1: invalid bundle');
  for (const key of PHASE1_KEYS) {
    if (key === 'station_settings' ? !(key in data) : !Array.isArray(data[key]))
      throw new Error(`app_bootstrap_phase1: incompatible bundle (${key})`);
  }
  return data;
}

/**
 * Phase 2 en TRANCHES, et plus en une seule requête géante.
 *
 * MESURÉ le 2026-12-02 sur la base réelle : `app_bootstrap_phase2()` renvoyait
 * **5 646 ko en UNE instruction, en 7,06 s**, alors que le rôle `authenticated`
 * est plafonné par Supabase à `statement_timeout = 8s`, sur une instance
 * « nano » (shared_buffers 224 Mo, work_mem 2,1 Mo).
 *
 * Il restait **0,94 s de marge**. Une connexion simultanée, une écriture, un
 * checkpoint ou un cache froid suffisait à dépasser les 8 s : Postgres annulait
 * la requête — `57014 canceling statement due to statement timeout`, 52 fois en
 * 33 minutes dans le journal fourni. Le disjoncteur de lecture se déclenchait
 * alors et bloquait AUSSI la phase 1 : « Backend cooling down » s'affichait sur
 * `app_bootstrap_phase1`, qui n'a jamais été la requête lente. Le démarrage
 * mourait sur une lecture d'ARRIÈRE-PLAN.
 *
 * Les tranches demandent les MÊMES 33 tables, avec le MÊME tri et les MÊMES
 * plafonds, en 5 instructions de 1,4 Mo au plus — mesurées à 142–192 ms
 * chacune. Leur union a été vérifiée clé par clé contre
 * `app_bootstrap_phase2()` : **33/33 clés identiques, 5 646 ko = 5 646 ko**.
 * Aucun solde, aucun total, aucun calcul ne change ; seul le découpage du
 * transport change.
 *
 * Les tailles en commentaire sont les tailles mesurées, pour que le prochain
 * qui déplace une table ici voie tout de suite ce qu'il déséquilibre.
 */
const PHASE2_HEAVY_SLICES: readonly (readonly string[])[] = [
  ['brigade_accounting'],                                      // ~1 399 ko
  ['brigade_accounting_justifications'],                       // ~1 381 ko
  ['treasury_transactions', 'tpe_transactions'],               // ~1 342 ko
  ['brigades', 'brigade_pompiste_assignments', 'bank_accounts',
    'brigade_decalage_alerts', 'pompiste_decalage_history'],   //   ~841 ko
];

/**
 * Les quatre grosses tranches ci-dessus, puis TOUT le reste de `PHASE2_KEYS`
 * (~683 ko mesurés) dans une dernière tranche **calculée**.
 *
 * Calculée, et pas recopiée : ajouter une table à la phase 2 la fait entrer
 * d'office dans la dernière tranche. Impossible d'en ajouter une et de la voir
 * disparaître silencieusement du démarrage parce qu'on a oublié de l'écrire
 * ici — le bug exact que ce découpage ne doit pas introduire.
 */
const PHASE2_SLICES: readonly (readonly string[])[] = (() => {
  const grouped = new Set(PHASE2_HEAVY_SLICES.flat());
  const rest = PHASE2_KEYS.filter(k => !grouped.has(k));
  return rest.length ? [...PHASE2_HEAVY_SLICES, rest] : PHASE2_HEAVY_SLICES;
})();

/**
 * Les tranches partent ensemble ; le budget de lecture partagé en limite déjà
 * la concurrence, donc rien ne submerge l'instance.
 *
 * Une tranche qui échoue ne verse AUCUNE clé : `q()` relit alors ces tables
 * une par une, avec leur propre statut à l'écran. Une tranche en échec ne se
 * fait donc jamais passer pour une liste vide réussie — c'est exactement la
 * garantie que le correctif précédent avait posée, et elle est conservée.
 *
 * Si la fonction est absente de TOUTES les tranches (base antérieure à cette
 * migration), on renvoie `null` et le chemin table par table d'origine reprend
 * tel quel.
 */
async function fetchPhase2Slices(): Promise<Record<string, any> | null> {
  const settled = await Promise.allSettled(
    PHASE2_SLICES.map(tbls => supabase.rpc('app_bootstrap_slice', { tbls: [...tbls] })),
  );

  const bundle: Record<string, any> = {};
  let missing = 0;
  let served = 0;

  settled.forEach((outcome, i) => {
    if (outcome.status !== 'fulfilled') return;            // réseau/annulation → repli par table
    const { data, error } = outcome.value as { data: any; error: any };
    if (error) {
      if (missingRpc(error)) missing++;
      return;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    for (const key of PHASE2_SLICES[i]) {
      if (Array.isArray(data[key])) { bundle[key] = data[key]; served++; }
    }
  });

  if (missing === PHASE2_SLICES.length) return null;        // RPC absente partout
  return served > 0 ? bundle : null;
}

/** Jointure PURE comptabilités de brigade + leurs justifications. Partagée par
 *  la lecture en direct ET le bundle de démarrage, pour que les deux chemins
 *  produisent exactement la même donnée. */
function mergeBrigadeAccountings(accountingsRaw: any[], justifRaw: any[]): BrigadeAccounting[] {
  const accountings = ((accountingsRaw as any[]) || []).map(mapBrigadeAccounting);
  const byId = new Map(accountings.map(a => [a.id, a]));
  ((justifRaw ?? []) as any[]).forEach((jr: any) => {
    const acct = byId.get(jr.accounting_id);
    if (!acct) return;
    (acct.justifications ||= []).push(mapBrigadeAccountingJustification(jr));
  });
  return accountings;
}

async function loadBrigadeAccountingsWithJustifications(): Promise<BrigadeAccounting[]> {
  // Les deux tables partent ENSEMBLE : la seconde attendait la première.
  // Lecture PAGINÉE : au-delà du plafond du serveur, les justifications les
  // plus anciennes ne remontaient plus — et l'historique d'un client se
  // réduisait alors aux dernières brigades chargées.
  const [accountingsRaw, justifRaw] = await Promise.all([
    db.getBrigadeAccountings(),
    dbSelectAll<any>('brigade_accounting_justifications'),
  ]);
  return mergeBrigadeAccountings(accountingsRaw as any[], justifRaw ?? []);
}

function mapBrigadeAccountingJustification(jr: any): BrigadeAccountingJustification {
  return {
    id: jr.id, accountingId: jr.accounting_id, clientId: jr.client_id || '',
    amount: +jr.amount || 0, clientType: jr.client_type, paymentMode: jr.payment_mode,
    notes: jr.notes, justificationType: jr.justification_type || 'CLIENT', bankAccountId: jr.bank_account_id ?? undefined,
    clientName: jr.client_name, fuelType: jr.fuel_type, liters: +jr.liters || 0,
    pricePerLiter: +jr.price_per_liter || 0, trackId: jr.track_id, pompisteId: jr.pompiste_id,
    expenseCategory: jr.expense_category ?? undefined,
  };
}

/**
 * Relit EN BASE la comptabilité d'une brigade, justifications comprises.
 *
 * Rouvrir une brigade « En attente » pour la compléter lit d'abord l'état de
 * l'écran. S'il a perdu la comptabilité (rafraîchissement arrivé trop tôt,
 * autre poste…), l'assistant repartait sans aucun bon ni justification — et
 * l'enregistrement créait alors une SECONDE comptabilité vide. La base fait
 * foi : on la relit avant de remplir l'assistant. Attend la file d'écriture,
 * pour ne jamais lire une comptabilité à moitié réécrite.
 */
export async function fetchBrigadeAccounting(brigadeId: string): Promise<BrigadeAccounting | undefined> {
  await whenWritesIdle();
  const { data: rows, error } = await supabase
    .from('brigade_accounting').select('*').eq('brigade_id', brigadeId);
  if (error || !rows?.length) return undefined;
  // Plusieurs comptabilités pour une brigade : celle qui porte des pièces
  // prime, sinon la plus récente.
  const accountings = (rows as any[]).map(mapBrigadeAccounting);
  const { data: jrows } = await supabase
    .from('brigade_accounting_justifications').select('*')
    .in('accounting_id', accountings.map(a => a.id));
  ((jrows ?? []) as any[]).forEach(jr => {
    const acct = accountings.find(a => a.id === jr.accounting_id);
    if (acct) (acct.justifications ||= []).push(mapBrigadeAccountingJustification(jr));
  });
  return accountings.find(a => (a.justifications?.length || 0) > 0) ?? accountings[accountings.length - 1];
}

/**
 * ─── Recharger un client SANS perdre son compte ─────────────────────────
 *
 * `mapClient` ne sait rendre que la LIGNE du client : ses rendez-vous et son
 * historique de mouvements repartent vides, parce qu'ils vivent dans deux autres
 * tables. Les relire ainsi — ce que faisaient l'abonnement temps réel ET le
 * rafraîchissement d'une minute — remplaçait chaque client par une fiche sans
 * mémoire :
 *
 *   • le règlement qu'on venait d'encaisser disparaissait de l'historique ;
 *   • la caisse Carburant, qui compte les espèces remises par les clients sur
 *     ce même historique (`lib/carburantSales`), reperdait le montant aussitôt ;
 *   • le journal de la Caisse Générale n'en gardait aucune trace non plus.
 *
 * Et comme l'enregistrement d'un règlement met à jour `clients.debt`, il déclenchait
 * lui-même l'événement qui l'effaçait de l'écran. Un client se recharge donc
 * TOUJOURS avec ses pièces — exactement comme les bons de livraison et les achats,
 * qui avaient déjà reçu ce traitement.
 */
async function loadClientsEnriched(): Promise<Client[]> {
  const [rows, appts, txs] = await Promise.all([
    db.getClients(),
    dbSelectAll<any>('client_appointments'),
    dbSelectAll<any>('client_transactions'),
  ]);
  return (rows as any[]).map(c => {
    const m = mapClient(c);
    m.appointments = rowsWhere(appts as any[], 'client_id', c.id)
      .map(a => ({ id: a.id, saleId: a.sale_id, date: a.date, amount: +a.amount, notes: a.notes, isPaid: a.is_paid }));
    m.transactionHistory = rowsWhere(txs as any[], 'client_id', c.id)
      .map(t => ({ id: t.id, date: t.date, type: t.type, amount: +t.amount, mode: t.mode, receiptNumber: t.receipt_number, receiptPhoto: t.receipt_photo_url, notes: t.notes }));
    return m;
  });
}

/** Même règle pour un fournisseur : ses échéances et ses règlements le suivent. */
async function loadSuppliersEnriched(): Promise<Supplier[]> {
  const [rows, appts, payments] = await Promise.all([
    db.getSuppliers(),
    supabase.from('supplier_appointments').select('*').then(r => { if (r.error) throw r.error; return r.data ?? []; }),
    supabase.from('supplier_debt_payments').select('*').then(r => { if (r.error) throw r.error; return r.data ?? []; }),
  ]);
  return (rows as any[]).map(s => {
    const m = mapSupplier(s);
    m.appointments = rowsWhere(appts as any[], 'supplier_id', s.id)
      .map(a => ({ id: a.id, purchaseId: a.purchase_id, date: a.date, amount: +a.amount, notes: a.notes, isPaid: a.is_paid }));
    m.debtPayments = rowsWhere(payments as any[], 'supplier_id', s.id)
      .map(p => ({ id: p.id, purchaseId: p.purchase_id, deliveryNoteId: p.delivery_note_id, date: p.date, amount: +p.amount, totalDue: +p.total_due, rest: +p.rest, paymentMode: p.payment_mode, chequeNumber: p.cheque_number, notes: p.notes }));
    return m;
  });
}

/**
 * Une vente magasin avec SES articles. Sans eux, le dossier d'un client affichait
 * bien la facture mais plus rien à l'intérieur — et le récapitulatif
 * « détail par article » du compte se vidait à chaque rafraîchissement.
 */
async function loadShopSalesEnriched(): Promise<ShopSale[]> {
  const [rows, items] = await Promise.all([
    dbSelectAll<any>('shop_sales'),
    dbSelectAll<any>('shop_sale_items', { orderBy: 'sale_id', ascending: true }),
  ]);
  return (rows as any[]).map(s => {
    const m = mapShopSale(s);
    m.items = rowsWhere(items as any[], 'sale_id', s.id)
      .map(i => ({ productId: i.product_id, productName: i.product_name, quantity: +i.quantity, price: +i.price, tva: +(i.tva ?? 0) }));
    return m;
  });
}

/* ── Worker loaders that re-merge payroll sub-records ─────────────────────────
 * The realtime refetch slices below must rebuild workers WITH their acomptes,
 * absences, salaires and décalages — otherwise a live event replaces the
 * Phase-2-enriched workers with bare rows, silently dropping those sub-records
 * (e.g. the Fiche Journalière "Dépenses" would lose acomptes & salaires). */
async function loadPompistesEnriched(): Promise<Pompiste[]> {
  const [rows, acomptes, absences, payments, decalage] = await Promise.all([
    db.getPompistes(),
    supabase.from('worker_acomptes').select('*').eq('worker_type', 'pompiste').then(r => { if (r.error) throw r.error; return r.data ?? []; }),
    supabase.from('worker_absences').select('*').eq('worker_type', 'pompiste').then(r => { if (r.error) throw r.error; return r.data ?? []; }),
    supabase.from('worker_payment_records').select('*').eq('worker_type', 'pompiste').then(r => { if (r.error) throw r.error; return r.data ?? []; }),
    supabase.from('pompiste_decalage_history').select('*').then(r => { if (r.error) throw r.error; return r.data ?? []; }),
  ]);
  return (rows as any[]).map(p => {
    const m = mapPompiste(p);
    m.acomptes      = rowsWhere(acomptes as any[], 'worker_id', p.id).map(mapAcompte);
    m.absences      = rowsWhere(absences as any[], 'worker_id', p.id).map(mapAbsence);
    m.paymentRecord = rowsWhere(payments as any[], 'worker_id', p.id).map(mapPaymentRecord);
    m.decalageHistory = (decalage as any[])
      .filter(d => d.pompiste_id === p.id)
      .map(d => ({ brigadeId: d.brigade_id, date: d.date, amount: +d.amount, type: d.type as 'BONUS' | 'RETENUE' }));
    return m;
  });
}
async function loadBrigadeChefsEnriched(): Promise<BrigadeChef[]> {
  const [rows, assignments, acomptes, absences, payments] = await Promise.all([
    db.getBrigadeChefs(),
    supabase.from('chef_pompiste_assignments').select('chef_id, pompiste_id').then(r => { if (r.error) throw r.error; return r.data ?? []; }),
    supabase.from('worker_acomptes').select('*').eq('worker_type', 'chef_brigade').then(r => { if (r.error) throw r.error; return r.data ?? []; }),
    supabase.from('worker_absences').select('*').eq('worker_type', 'chef_brigade').then(r => { if (r.error) throw r.error; return r.data ?? []; }),
    supabase.from('worker_payment_records').select('*').eq('worker_type', 'chef_brigade').then(r => { if (r.error) throw r.error; return r.data ?? []; }),
  ]);
  return (rows as any[]).map(c => {
    const m = mapBrigadeChef(c);
    m.pompisteIds   = rowsWhere(assignments as any[], 'chef_id', c.id).map(a => a.pompiste_id);
    m.acomptes      = rowsWhere(acomptes as any[], 'worker_id', c.id).map(mapAcompte);
    m.absences      = rowsWhere(absences as any[], 'worker_id', c.id).map(mapAbsence);
    m.paymentRecord = rowsWhere(payments as any[], 'worker_id', c.id).map(mapPaymentRecord);
    return m;
  });
}
async function loadGerantsEnriched(): Promise<GerantWorker[]> {
  const [rows, acomptes, absences, payments] = await Promise.all([
    db.getGerants(),
    supabase.from('worker_acomptes').select('*').eq('worker_type', 'gerant').then(r => { if (r.error) throw r.error; return r.data ?? []; }),
    supabase.from('worker_absences').select('*').eq('worker_type', 'gerant').then(r => { if (r.error) throw r.error; return r.data ?? []; }),
    supabase.from('worker_payment_records').select('*').eq('worker_type', 'gerant').then(r => { if (r.error) throw r.error; return r.data ?? []; }),
  ]);
  return (rows as any[]).map(g => {
    const m = mapGerant(g);
    m.acomptes      = rowsWhere(acomptes as any[], 'worker_id', g.id).map(mapAcompte);
    m.absences      = rowsWhere(absences as any[], 'worker_id', g.id).map(mapAbsence);
    m.paymentRecord = rowsWhere(payments as any[], 'worker_id', g.id).map(mapPaymentRecord);
    return m;
  });
}
async function loadMagasinWorkersEnriched(): Promise<MagasinWorker[]> {
  const [rows, acomptes, absences, payments] = await Promise.all([
    db.getMagasinWorkers(),
    supabase.from('worker_acomptes').select('*').eq('worker_type', 'magasin').then(r => { if (r.error) throw r.error; return r.data ?? []; }),
    supabase.from('worker_absences').select('*').eq('worker_type', 'magasin').then(r => { if (r.error) throw r.error; return r.data ?? []; }),
    supabase.from('worker_payment_records').select('*').eq('worker_type', 'magasin').then(r => { if (r.error) throw r.error; return r.data ?? []; }),
  ]);
  return (rows as any[]).map(w => {
    const m = mapMagasinWorker(w);
    m.acomptes      = rowsWhere(acomptes as any[], 'worker_id', w.id).map(mapAcompte);
    m.absences      = rowsWhere(absences as any[], 'worker_id', w.id).map(mapAbsence);
    m.paymentRecord = rowsWhere(payments as any[], 'worker_id', w.id).map(mapPaymentRecord);
    return m;
  });
}

/** Lève l'erreur d'une lecture supabase-js, sinon rend ses lignes. */
function rowsOrThrow<T = any>(r: { data: T[] | null; error: unknown }): T[] {
  if (r.error) throw r.error;
  return r.data ?? [];
}

/**
 * Bons de livraison AVEC leurs photos, lignes et règlements — partagé par la
 * relecture temps réel et la relecture d'un lot de démarrage en échec. Sans
 * leurs `items`, une modification ou suppression ultérieure ne remettrait en
 * cuve que la première ligne.
 */
async function loadDeliveryNotesEnriched(): Promise<Partial<AppState>> {
  const [raw, photosData, paymentsData, itemsData] = await Promise.all([
    db.getDeliveryNotes(),
    supabase.from('delivery_note_photos').select('*').then(rowsOrThrow),
    supabase.from('delivery_note_payments').select('*').then(rowsOrThrow),
    supabase.from('delivery_note_items').select('*').then(rowsOrThrow),
  ]);
  const deliveryNotes = (raw as any[]).map(d => {
    const m = mapDeliveryNote(d);
    m.photos   = rowsWhere(photosData as any[], 'delivery_note_id', d.id).map(p => p.photo_url);
    m.items    = rowsWhere(itemsData as any[], 'delivery_note_id', d.id).map(mapDeliveryNoteItem);
    m.payments = rowsWhere(paymentsData as any[], 'delivery_note_id', d.id).map(p => ({ id: p.id, date: p.date, amount: +p.amount, mode: p.mode, receiptNumber: p.receipt_number, receiptPhoto: p.receipt_photo_url }));
    return m;
  });
  return { deliveryNotes };
}

/** Achats AVEC leurs lignes et règlements (même raison que les bons). */
async function loadPurchasesEnriched(): Promise<Partial<AppState>> {
  const [data, items, pays] = await Promise.all([
    supabase.from('purchases').select('*').order('created_at', { ascending: false }).limit(500).then(rowsOrThrow),
    supabase.from('purchase_items').select('*').then(rowsOrThrow),
    supabase.from('purchase_payments').select('*').then(rowsOrThrow),
  ]);
  return { purchases: buildPurchases(data as any[], items as any[], pays as any[]) };
}

/**
 * ─── Les LOTS de la phase 2 ──────────────────────────────────────────────────
 *
 * Un lot = les tables qui ne valent rien l'une sans l'autre (une vente et ses
 * articles, un bon et ses lignes, un employé et sa paie…). Au démarrage, un
 * lot n'est appliqué que si TOUTES ses tables ont été lues : jamais de vente
 * sans articles présentée comme complète.
 *
 * Avant, la phase 2 était UN `Promise.all` : la première table en échec
 * (délai dépassé, disjoncteur de lecture ouvert) faisait tomber tout le lot de
 * 33 tables, et l'écran annonçait « Erreur de chargement : Erreur inconnue.
 * Rechargez la page. » Désormais un lot en échec est simplement RELU, seul et
 * automatiquement ; le reste de l'application est déjà là.
 */
type Phase2Unit =
  | 'brigades' | 'treasury' | 'brigadeAccountings' | 'decalageAlerts' | 'tpe'
  | 'fuelSales' | 'shopSales' | 'deliveryNotes' | 'purchases' | 'expenses'
  | 'inventories' | 'dailyReports' | 'payroll' | 'suppliers' | 'clients'
  | 'fuelInvoices' | 'fuelReceipts';

/** Ressources de chargement (statuts à l'écran) couvertes par chaque lot. */
const PHASE2_UNIT_TABLES: Record<Phase2Unit, readonly string[]> = {
  brigades: ['Brigades', 'Brigade Assignments'],
  treasury: ['Bank Accounts', 'Treasury'],
  brigadeAccountings: ['Brigade Accountings'],
  decalageAlerts: ['Brigade Décalage Alerts'],
  tpe: ['TPE Transactions'],
  fuelSales: ['Fuel Sales'],
  shopSales: ['Shop Sales', 'Shop Sale Items'],
  deliveryNotes: ['Delivery Notes', 'DN Photos', 'Delivery Note Items', 'DN Payments'],
  purchases: ['Purchases', 'Purchase Items', 'Purchase Payments'],
  expenses: ['Expenses'],
  inventories: ['Inventories'],
  dailyReports: ['Daily Reports'],
  payroll: ['Worker Acomptes', 'Worker Absences', 'Payment Records', 'Décalage History'],
  suppliers: ['Supplier Appointments', 'Supplier Debt Payments'],
  clients: ['Client Appointments', 'Client Transactions'],
  fuelInvoices: ['Fuel Invoices', 'Fuel Invoice BLs'],
  fuelReceipts: ['Fuel Receipts', 'Fuel Receipt Invoices'],
};

/**
 * Relecture COMPLÈTE d'un lot, parents compris — même résultat que le mapping
 * de la phase 2. Les parents sont relus eux aussi : un lot relu une minute
 * plus tard ne doit pas recoller des sous-lignes fraîches sur des employés ou
 * des clients figés au démarrage.
 */
const PHASE2_UNIT_LOADERS: Record<Phase2Unit, () => Promise<Partial<AppState>>> = {
  brigades: async () => {
    const [raw, assignRaw] = await Promise.all([
      db.getBrigades(),
      supabase.from('brigade_pompiste_assignments').select('brigade_id, pompiste_id').then(rowsOrThrow),
    ]);
    return {
      brigades: (raw as any[]).map(b => {
        const m = mapBrigade(b);
        m.pompisteIds = rowsWhere(assignRaw as any[], 'brigade_id', b.id).map(a => a.pompiste_id);
        return m;
      }),
    };
  },
  treasury: async () => {
    const [txRaw, banksRaw] = await Promise.all([db.getTreasuryTransactions(), db.getBankAccounts()]);
    const treasuryTransactions = (txRaw as any[]).map(mapTreasuryTx);
    return {
      treasuryTransactions,
      bankAccounts: (banksRaw as any[]).map(mapBankAccount)
        .map(b => ({ ...b, balance: bankBalanceOf(b, treasuryTransactions) })),
    };
  },
  brigadeAccountings: async () => ({ brigadeAccountings: await loadBrigadeAccountingsWithJustifications() }),
  decalageAlerts: async () => ({
    brigadeDecalageAlerts: (await supabase.from('brigade_decalage_alerts').select('*')
      .order('created_at', { ascending: false }).limit(200).then(rowsOrThrow)).map(mapBrigadeDecalageAlert),
  }),
  tpe: async () => ({
    tpeTransactions: (await supabase.from('tpe_transactions').select('*')
      .order('date', { ascending: false }).then(rowsOrThrow)).map(mapTpeTransaction),
  }),
  fuelSales: async () => ({ fuelSales: ((await dbSelectAll<any>('fuel_sales')) as any[]).map(mapFuelSale) }),
  shopSales: async () => ({ shopSales: await loadShopSalesEnriched() }),
  deliveryNotes: loadDeliveryNotesEnriched,
  purchases: loadPurchasesEnriched,
  expenses: async () => ({ expenses: ((await db.getExpenses()) as any[]).map(mapExpense) }),
  inventories: async () => ({ inventories: ((await db.getInventories()) as any[]).map(mapInventory) }),
  dailyReports: async () => ({ dailyReports: ((await db.getDailyReports()) as any[]).map(mapDailyReport) }),
  payroll: async () => {
    const [pompistes, brigadeChefs, gerants, magasinWorkers] = await Promise.all([
      loadPompistesEnriched(), loadBrigadeChefsEnriched(), loadGerantsEnriched(), loadMagasinWorkersEnriched(),
    ]);
    return { pompistes, brigadeChefs, gerants, magasinWorkers };
  },
  suppliers: async () => ({ suppliers: await loadSuppliersEnriched() }),
  clients: async () => ({ clients: await loadClientsEnriched() }),
  fuelInvoices: async () => {
    const [rows, bls] = await Promise.all([
      supabase.from('fuel_invoices').select('*').order('created_at', { ascending: false }).limit(500).then(rowsOrThrow),
      supabase.from('fuel_invoice_bls').select('*').then(rowsOrThrow),
    ]);
    return {
      fuelInvoices: (rows as any[]).map(r => {
        const m = mapFuelInvoice(r);
        m.deliveryNoteIds = rowsWhere(bls as any[], 'invoice_id', r.id).map(b => b.delivery_note_id);
        return m;
      }),
    };
  },
  fuelReceipts: async () => {
    const [rows, links] = await Promise.all([
      supabase.from('fuel_receipts').select('*').order('created_at', { ascending: false }).limit(500).then(rowsOrThrow),
      supabase.from('fuel_receipt_invoices').select('*').then(rowsOrThrow),
    ]);
    return {
      fuelReceipts: (rows as any[]).map(r => {
        const m = mapFuelReceipt(r);
        m.invoiceIds = rowsWhere(links as any[], 'receipt_id', r.id).map(b => b.invoice_id);
        return m;
      }),
    };
  },
};

/** Lots sans lesquels on ne peut pas créer de brigade (voir `isSyncing`). */
const HISTORY_UNITS: readonly Phase2Unit[] = ['brigades', 'brigadeAccountings'];

/** Délais des relectures automatiques d'un lot en échec (après le disjoncteur de 30 s). */
const UNIT_RETRY_DELAYS_MS = [35_000, 60_000, 120_000, 240_000, 300_000];
const MAX_UNIT_RETRIES = 12;
/** Nouveaux essais automatiques du démarrage complet quand la phase 1 échoue. */
const PHASE1_AUTO_RETRY_DELAYS_MS = [20_000, 45_000, 90_000];

/** Marque d'une lecture de démarrage qui a échoué (jamais confondue avec `[]`). */
const LOAD_FAILED: unique symbol = Symbol('load-failed');

function mapBrigadeDecalageAlert(r: any): BrigadeDecalageAlert {
  return {
    id: r.id, brigadeId: r.brigade_id, brigadeDate: r.brigade_date,
    startDatetime: r.start_datetime, endDatetime: r.end_datetime,
    chefId: r.chef_id, chefName: r.chef_name,
    alertType: r.alert_type, tankId: r.tank_id, tankName: r.tank_name,
    pompisteId: r.pompiste_id, pompisteName: r.pompiste_name,
    decalageLiters: +r.decalage_liters, decalageAmount: +r.decalage_amount,
    workersInfo: r.workers_info || [], isDismissed: r.is_dismissed,
    createdAt: r.created_at
  };
}
function mapTpeTransaction(r: any): TpeTransaction {
  return {
    id: r.id, brigadeId: r.brigade_id, accountingId: r.accounting_id, date: r.date,
    mode: r.mode, clientName: r.client_name, clientId: r.client_id,
    fuelType: r.fuel_type, liters: +r.liters || 0, pricePerLiter: +r.price_per_liter || 0,
    amount: +r.amount || 0, trackId: r.track_id, trackName: r.track_name,
    pompisteId: r.pompiste_id, pompisteName: r.pompiste_name, notes: r.notes,
    createdAt: r.created_at,
  };
}
function mapFuelSale(r: any): FuelSale {
  return { id: r.id, date: r.date, pumpId: r.pump_id, liters: +r.liters, pricePerLiter: +r.price_per_liter, total: +r.total, paymentMode: r.payment_mode, clientId: r.client_id, bonNumber: r.bon_number, bonPhoto: r.bon_photo_url, bonPhotoUrl: r.bon_photo_url, pompisteId: r.pompiste_id, brigadeId: r.brigade_id };
}
function mapShopSale(r: any): ShopSale {
  return { id: r.id, date: r.date, clientId: r.client_id, sellerId: r.seller_id, items: [], subtotal: +r.subtotal, tvaAmount: +r.tva_amount, total: +r.total, paymentMode: r.payment_mode, chequeNumber: r.cheque_number, bonNumber: r.bon_number, bonPhoto: r.bon_photo_url, bonPhotoUrl: r.bon_photo_url, amountPaid: +r.amount_paid, rest: +r.rest, status: r.status, notes: r.notes, printedAt: r.printed_at, invoiceImageUrl: r.invoice_image_url };
}
function mapDeliveryNote(r: any): DeliveryNote {
  return { id: r.id, date: r.date, supplierId: r.supplier_id, tankId: r.tank_id, liters: +r.liters, pricePerLiter: +r.price_per_liter, status: r.status, total: +r.total, expiryDate: r.expiry_date, blNumber: r.bl_number, blDate: r.bl_date, creationDate: r.creation_date, immatriculation: r.immatriculation, driverId: r.driver_id, items: [], photos: [], payments: [] };
}
function mapFuelInvoice(r: any): FuelInvoice {
  return {
    id: r.id, invoiceNumber: r.invoice_number, invoiceDate: r.invoice_date,
    creationDate: r.creation_date, receptionDate: r.reception_date,
    deliveryNoteIds: [], // loaded separately from fuel_invoice_bls
    tvaActive: r.tva_active, tvaRate: +r.tva_rate, subtotal: +r.subtotal,
    tvaAmount: +r.tva_amount, total: +r.total, amountPaid: +r.amount_paid,
    rest: +r.rest, status: r.status, appointmentDate: r.appointment_date,
    appointmentAmount: r.appointment_amount ? +r.appointment_amount : undefined,
    appointmentNotes: r.appointment_notes, invoiceImageUrl: r.invoice_image_url, notes: r.notes
  };
}
function mapFuelReceipt(r: any): FuelReceipt {
  return {
    id: r.id, receiptNumber: r.receipt_number, receiptDate: r.receipt_date,
    creationDate: r.creation_date, invoiceIds: [],
    totalInvoiced: +r.total_invoiced, amountPaid: +r.amount_paid,
    rest: +r.rest, isDebtPayment: r.is_debt_payment,
    receiptImageUrl: r.receipt_image_url, notes: r.notes
  };
}
function mapDeliveryNoteItem(r: any): DeliveryNoteItem {
  return { id: r.id, deliveryNoteId: r.delivery_note_id, tankId: r.tank_id, liters: +r.liters, pricePerLiter: +r.price_per_liter, total: +r.total };
}
function mapPurchase(r: any): Purchase {
  return { id: r.id, date: r.date, supplierId: r.supplier_id, invoiceNumber: r.invoice_number, dueDate: r.due_date, driverId: r.driver_id, items: [], total: +r.total, amountPaid: +r.amount_paid, rest: +r.rest, status: r.status, paymentMode: r.payment_mode, chequeNumber: r.cheque_number, linkedDeliveryNoteId: r.linked_delivery_note_id, payments: [], notes: r.notes, type: r.type, tvaRate: +(r.tva_rate ?? 0), tvaActive: r.tva_active, tankId: r.tank_id, receiptPhoto: r.receipt_photo_url,
    blNumber: r.bl_number ?? undefined, discountType: r.discount_type ?? undefined, discountValue: r.discount_value != null ? +r.discount_value : undefined,
    discountAmount: r.discount_amount != null ? +r.discount_amount : undefined, subtotal: r.subtotal != null ? +r.subtotal : undefined,
    tvaAmount: r.tva_amount != null ? +r.tva_amount : undefined,
    appointmentActive: r.appointment_active ?? undefined, appointmentDate: r.appointment_date ?? undefined,
    appointmentAmount: r.appointment_amount != null ? +r.appointment_amount : undefined,
    appointmentNotes: r.appointment_notes ?? undefined, appointmentPaid: r.appointment_paid ?? undefined,
    appointmentPaidAt: r.appointment_paid_at ?? undefined };
}
/**
 * Sub-records of an achat. `mapPurchase` leaves `items` / `payments` empty, so
 * EVERY path that rebuilds the purchases slice must re-attach them through this
 * helper. A lossy refetch used to drop `items`, and a later edit or delete then
 * rolled back nothing at all on the cuves (the rollback reads `items`).
 */
function mapPurchaseItemRow(i: any): PurchaseItem {
  return {
    productId: i.product_id, productName: i.product_name, quantity: +i.quantity,
    buyPrice: +i.buy_price, sellingPrice: +i.selling_price,
    minStock: i.min_stock ? +i.min_stock : undefined, unit: i.unit, total: +i.total,
    tankId: i.tank_id, tvaActive: i.tva_active, tvaRate: +(i.tva_rate ?? 0),
  };
}
function mapPurchasePaymentRow(pay: any): PurchasePayment {
  return {
    id: pay.id, date: pay.date, amount: +pay.amount, mode: pay.mode,
    chequeNumber: pay.cheque_number ?? undefined,
    bordereauNumber: pay.bordereau_number ?? undefined,
    accountId: pay.account_id ?? undefined,
    notes: pay.notes ?? undefined,
  };
}
/** Rebuilds the full purchases slice (header + cuve lines + règlements). */
function buildPurchases(rows: any[], itemRows: any[], paymentRows: any[]): Purchase[] {
  return (rows ?? []).map(p => {
    const m = mapPurchase(p);
    m.items    = (itemRows    ?? []).filter((i: any)   => i.purchase_id === p.id).map(mapPurchaseItemRow);
    m.payments = (paymentRows ?? []).filter((pay: any) => pay.purchase_id === p.id).map(mapPurchasePaymentRow);
    return m;
  });
}
function mapExpense(r: any): Expense {
  return { id: r.id, date: r.date, category: r.category, amount: +r.amount, description: r.description, paymentMode: r.payment_mode, chequeNumber: r.cheque_number, bordereauNumber: r.bordereau_number ?? undefined, accountId: r.account_id ?? undefined, part: (r.part || 'carburant') as TreasuryPart, paidBy: r.paid_by, recipient: r.recipient, status: r.status, receipt: r.receipt_url, receiptUrl: r.receipt_url, createdBy: r.created_by, brigadeId: r.brigade_id ?? undefined, brigadeJustificationId: r.brigade_justification_id ?? undefined, pompisteId: r.pompiste_id ?? undefined };
}
function mapBankAccount(r: any): BankAccount {
  return {
    id: r.id, name: r.name, accountNumber: r.account_number,
    initialBalance: +(r.initial_balance ?? 0), balance: +(r.balance ?? 0),
    notes: r.notes, createdAt: r.created_at,
  };
}
function mapTreasuryTx(r: any): TreasuryTransaction {
  return {
    id: r.id, date: r.date, kind: r.kind, amount: +(r.amount ?? 0),
    description: r.description, accountFrom: r.account_from ?? undefined,
    accountTo: r.account_to ?? undefined, part: r.part || 'systeme',
    refType: r.ref_type ?? undefined, refId: r.ref_id ?? undefined,
    chequeNumber: r.cheque_number ?? undefined, bordereauNumber: r.bordereau_number ?? undefined,
    createdBy: r.created_by ?? undefined, createdAt: r.created_at,
  };
}
function treasuryTxToRow(t: TreasuryTransaction) {
  return {
    id: t.id, date: t.date, kind: t.kind, amount: t.amount, description: t.description ?? null,
    account_from: t.accountFrom ?? null, account_to: t.accountTo ?? null, part: t.part,
    ref_type: t.refType ?? null, ref_id: t.refId ?? null,
    cheque_number: t.chequeNumber ?? null, bordereau_number: t.bordereauNumber ?? null,
    created_by: t.createdBy ?? null,
  };
}
function mapInventory(r: any): Inventory {
  return { id: r.id, name: r.name, description: r.description, date: r.date, user: r.user_name, type: r.type, status: r.status, fuelGaps: r.fuel_gaps || [], pumpIndexGaps: r.pump_index_gaps || [], productGaps: r.product_gaps || [], adjustmentReason: r.adjustment_reason, adjustedAt: r.adjusted_at };
}
function mapDailyReport(r: any): DailyReport {
  return { id: r.id, date: r.date, fuelRevenue: +r.fuel_revenue, shopRevenue: +r.shop_revenue, totalExpenses: +r.total_expenses, cashToDeposit: +r.cash_to_deposit, tankVariations: r.tank_variations || [], brigadeIds: r.brigade_ids || [] };
}
function mapNozzle(r: any): PumpNozzle {
  return { id: r.id, pumpId: r.pump_id, name: r.name, tankId: r.tank_id ?? undefined, lastIndex: +r.last_index, startIndex: +r.start_index, status: r.status || 'Actif', createdAt: r.created_at ?? undefined };
}
function mapSettings(r: any): StationSettings {
  return { name: r.name, logo: r.logo_url, logoUrl: r.logo_url, address: r.address, phone: r.phone, email: r.email, fiscalId: r.fiscal_id, rc: r.rc, fuelPrices: r.fuel_prices || emptySettings.fuelPrices, fuelBuyPrices: r.fuel_buy_prices || emptySettings.fuelBuyPrices, conversionTables: r.conversion_tables || {}, productCategories: r.product_categories || emptySettings.productCategories, expenseCategories: r.expense_categories || emptySettings.expenseCategories, productUnits: r.product_units || DEFAULT_PRODUCT_UNITS, decalagePositifActif: r.decalage_positif_actif, decalageNegatifActif: r.decalage_negatif_actif, decalagePositifSeuil: +(r.decalage_positif_seuil ?? 0), decalageNegatifSeuil: +(r.decalage_negatif_seuil ?? 0) };
}
function mapAcompte(r: any): Acompte {
  return { id: r.id, date: r.date, amount: +r.amount, description: r.description, isPaid: r.is_paid, monthPaid: r.month_paid };
}
function mapAbsence(r: any): Absence {
  return { id: r.id, date: r.date, cost: +r.cost, description: r.description, isPaid: r.is_paid, monthPaid: r.month_paid };
}
function mapPaymentRecord(r: any): WorkerPaymentRecord {
  return { id: r.id, month: r.month, baseSalary: +r.base_salary, totalAcomptes: +r.total_acomptes, totalAbsences: +r.total_absences, bonusDecalage: +(r.bonus_decalage ?? 0), retenueDecalage: +(r.retenue_decalage ?? 0), netSalary: +r.net_salary, amount: +r.net_salary, paymentDate: r.payment_date, paymentMode: r.payment_mode, chequeNumber: r.cheque_number, notes: r.notes, isPaid: r.is_paid, paidDays: r.paid_days ?? undefined, paidMonths: r.paid_months ?? undefined, decalageIds: r.decalage_ids ?? undefined, primeType: r.prime_type ?? undefined, primeValue: r.prime_value != null ? +r.prime_value : undefined, primeAmount: r.prime_amount != null ? +r.prime_amount : undefined };
}

/**
 * Reports a client movement onto the `clients` row itself.
 *
 * `ADD_CLIENT_PAYMENT` only inserts the line in `client_transactions`; without
 * this the reducer's optimistic debt/balance would be wiped by the refresh that
 * re-reads the client from the database right after. Only PAYMENT (lowers the
 * debt) and RECHARGE (raises the advance) touch the account — a SALE line is
 * pure history, its accounting is carried by the caller's own UPDATE_CLIENT.
 */
async function applyClientPaymentToAccount(
  clientId: string,
  payment: { type: 'PAYMENT' | 'RECHARGE' | 'SALE'; amount: number },
): Promise<void> {
  if (payment.type === 'SALE') return;
  // maybeSingle() avoids a 406 if the client was concurrently deleted.
  const { data } = await supabase.from('clients').select('balance, debt, advance_balance').eq('id', clientId).maybeSingle();
  if (!data) return;
  // Une recharge crédite les DEUX colonnes de l'avance : `balance`, que cet
  // écran a toujours alimentée, et `advance_balance`, la seule que la
  // consommation d'un bon de brigade décrémente. Tant qu'une seule bougeait,
  // les deux racontaient une histoire différente du même compte.
  const patch = payment.type === 'PAYMENT'
    ? { debt: Math.max(0, (+data.debt || 0) - payment.amount) }
    : {
      balance: (+data.balance || 0) + payment.amount,
      advance_balance: (+(data.advance_balance ?? data.balance) || 0) + payment.amount,
    };
  await supabase.from('clients').update(patch).eq('id', clientId);
}

/**
 * Report d'une CORRECTION ou d'une SUPPRESSION de mouvement client sur la fiche.
 *
 * Même raison d'être que `applyClientPaymentToAccount` : la table
 * `client_transactions` porte l'historique, mais les colonnes `debt` /
 * `balance` / `advance_balance` sont des compteurs qu'il faut bouger à la main,
 * sinon le rafraîchissement qui suit l'écriture rendrait l'ancien solde.
 *
 * `delta` est la variation du montant encaissé : positif quand le règlement
 * grossit, négatif quand il rétrécit ou disparaît.
 */
async function applyClientPaymentDelta(
  clientId: string, type: 'PAYMENT' | 'RECHARGE' | 'SALE', delta: number,
): Promise<void> {
  if (type === 'SALE' || !delta) return;
  const { data } = await supabase.from('clients').select('balance, debt, advance_balance').eq('id', clientId).maybeSingle();
  if (!data) return;
  const patch = type === 'PAYMENT'
    ? { debt: Math.max(0, (+data.debt || 0) - delta) }
    : {
      balance: Math.max(0, (+data.balance || 0) + delta),
      advance_balance: Math.max(0, (+(data.advance_balance ?? data.balance) || 0) + delta),
    };
  await supabase.from('clients').update(patch).eq('id', clientId);
}

async function cleanBrigadeDependencies(brigadeId: string): Promise<void> {
  // 1. Delete brigade_decalage_alerts for this brigade
  await supabase.from('brigade_decalage_alerts').delete().eq('brigade_id', brigadeId);
  // 2. Delete brigade_pompiste_assignments for this brigade
  await supabase.from('brigade_pompiste_assignments').delete().eq('brigade_id', brigadeId);
  // 3. Delete pompiste_decalage_history for this brigade
  await supabase.from('pompiste_decalage_history').delete().eq('brigade_id', brigadeId);
  // 4. Delete fuel_sales for this brigade
  await supabase.from('fuel_sales').delete().eq('brigade_id', brigadeId);
  // 5. Delete brigade_accounting_justifications associated with this brigade's accounting
  const { data: accountings } = await supabase.from('brigade_accounting').select('id').eq('brigade_id', brigadeId);
  if (accountings && accountings.length > 0) {
    const accIds = accountings.map(a => a.id);
    await supabase.from('brigade_accounting_justifications').delete().in('accounting_id', accIds);
  }
  // 6. Delete brigade_accounting rows
  await supabase.from('brigade_accounting').delete().eq('brigade_id', brigadeId);
  // 7. Les lignes du grand livre écrites par cette brigade — les espèces remises
  //    ET les encaissements TPE / TAG. Sans ce ménage, la brigade disparaissait
  //    de l'écran mais son argent restait sur la caisse et sur les comptes
  //    bancaires, sans plus aucune pièce pour l'expliquer.
  await supabase.from('treasury_transactions').delete()
    .eq('ref_type', 'brigade').eq('ref_id', brigadeId);
  // 8. Les dépenses justifiées sur cette brigade (`lib/brigadeExpenses.ts`).
  //    La colonne peut ne pas exister encore : l'erreur ne doit pas empêcher la
  //    suppression de la brigade elle-même.
  const { error: expErr } = await supabase.from('expenses').delete().eq('brigade_id', brigadeId);
  if (expErr) console.warn('[brigade] dépenses de brigade non supprimées :', expErr.message);
}

// ─── Mouvements de cuve rejouables ─────────────────────────────────────────────
/** Identifiants des mouvements d'une action, stables d'un essai à l'autre. */
const tankOpIds = new WeakMap<object, string[]>();
function tankOpIdsFor(action: { payload: unknown[] }): string[] {
  let ids = tankOpIds.get(action);
  if (!ids) { ids = action.payload.map(() => newId()); tankOpIds.set(action, ids); }
  return ids;
}
/** La base n'a pas encore la RPC idempotente : on n'insiste pas à chaque appel. */
let tankOnceRpcMissing = false;
function isMissingRpc(error: { code?: string; message?: string }): boolean {
  return error.code === 'PGRST202' || error.code === '42883'
    || /could not find the function|function .* does not exist/i.test(error.message || '');
}

// ─── File d'écriture ──────────────────────────────────────────────────────────
/**
 * Les écritures partent UNE PAR UNE, dans l'ordre où l'écran les a produites.
 *
 * Enregistrer une brigade déclenche des dizaines d'écritures (la brigade, sa
 * comptabilité, ses justifications, les lignes de trésorerie, les pistolets,
 * les cuves…). Elles partaient toutes en même temps : sur le lien d'une
 * station, elles se marchaient dessus, chacune attendait son tour en
 * consommant son budget, et trois d'entre elles finissaient en « TimeoutError »
 * — la brigade, la suppression et l'insertion des lignes de trésorerie. L'écran
 * annulait alors ces changements, et la cuve ne voyait jamais ses litres
 * retirés. En file, chaque requête a tout son budget, la base ne voit plus
 * d'écritures concurrentes sur les mêmes lignes, et l'ordre parent → enfant
 * (brigade avant comptabilité, suppression avant réinsertion) est garanti.
 */
let writeChain: Promise<unknown> = Promise.resolve();
let pendingWrites = 0;
/** Augmente à chaque écriture mise en file : sert à détecter une lecture dépassée. */
let writeGeneration = 0;
export function pendingWriteCount(): number { return pendingWrites; }
/**
 * Se résout quand la file d'écriture est VIDE.
 *
 * Une relecture temps réel lancée pendant que la file se vide remplaçait l'état
 * de l'écran par une base encore incomplète. Cas typique : enregistrer une
 * brigade « En attente » — la ligne `brigades` arrive en premier, l'événement
 * temps réel relit aussitôt les comptabilités… avant que la comptabilité et ses
 * justifications (les bons !) ne soient écrites. L'écran les perdait, et
 * rouvrir la brigade pour la compléter la montrait sans aucun bon.
 */
export async function whenWritesIdle(): Promise<void> {
  while (pendingWrites > 0) await writeChain.catch(() => undefined);
}
function enqueueWrite<T>(job: () => Promise<T>): Promise<T> {
  pendingWrites++;
  writeGeneration++;
  const run = writeChain.then(job, job);
  writeChain = run.catch(() => undefined).finally(() => { pendingWrites--; });
  return run;
}

/**
 * ─── Écritures groupées ──────────────────────────────────────────────────────
 *
 * Enregistrer une brigade enchaîne des séries d'écritures IDENTIQUES sur des
 * lignes différentes : vingt pistolets mis à jour, les lignes de trésorerie
 * supprimées puis recréées, les dépenses, les comptes clients… En file stricte,
 * chacune attendait la précédente : vingt allers-retours pour vingt pistolets.
 *
 * Des actions CONSÉCUTIVES du même type, sur des lignes DIFFÉRENTES, forment
 * désormais un lot envoyé d'un coup (en parallèle). L'ordre entre les lots ne
 * change pas : un lot ne prend que des actions qui se suivent, et se ferme dès
 * qu'une autre action est mise en file. Deux écritures sur la MÊME ligne ne sont
 * jamais dans le même lot.
 */
const BATCHABLE = new Set<string>([
  'UPDATE_NOZZLE',
  'ADD_TREASURY_TX', 'DELETE_TREASURY_TX',
  'ADD_EXPENSE', 'UPDATE_EXPENSE', 'DELETE_EXPENSE',
  'ADD_BRIGADE_DECALAGE_ALERT',
  'UPDATE_CLIENT',
]);
const MAX_BATCH = 25;
interface WriteBatch {
  type: string;
  keys: Set<unknown>;
  items: Array<{ action: AppAction; resolve: () => void; reject: (e: unknown) => void }>;
  started: boolean;
}
let openBatch: WriteBatch | null = null;

function entityKeyOf(action: AppAction): unknown {
  const p = (action as any).payload;
  return typeof p === 'string' ? p : p?.id;
}

function enqueueSync(action: AppAction): Promise<void> {
  const key = entityKeyOf(action);
  const batchable = BATCHABLE.has(action.type) && key !== undefined && key !== null;
  const b = openBatch;
  if (batchable && b && !b.started && b.type === action.type && !b.keys.has(key) && b.items.length < MAX_BATCH) {
    b.keys.add(key);
    writeGeneration++;
    return new Promise<void>((resolve, reject) => b.items.push({ action, resolve, reject }));
  }
  openBatch = null;
  if (!batchable) return enqueueWrite(() => syncToSupabase(action));

  const batch: WriteBatch = { type: action.type, keys: new Set([key]), items: [], started: false };
  const first = new Promise<void>((resolve, reject) => batch.items.push({ action, resolve, reject }));
  openBatch = batch;
  void enqueueWrite(async () => {
    batch.started = true;
    if (openBatch === batch) openBatch = null;
    const results = await Promise.allSettled(batch.items.map(it => syncToSupabase(it.action)));
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') batch.items[i].resolve();
      else batch.items[i].reject(r.reason);
    });
  });
  return first;
}

if (typeof window !== 'undefined') {
  // Fermer l'onglet pendant que la file se vide perdrait les écritures restantes.
  window.addEventListener('beforeunload', (e) => {
    if (pendingWrites > 0) { e.preventDefault(); e.returnValue = ''; }
  });
}

// ─── Supabase sync function (standalone, not a hook) ─────────────────────────
// This is extracted here so AppProvider can wrap dispatch with it.
// NOTE: errors are intentionally NOT caught here — they propagate to
// syncedDispatch which shows a toast and reverts the optimistic change.
async function syncToSupabase(action: AppAction): Promise<void> {
  switch (action.type) {
      case 'ADD_TANK':
        await db.addTank({ id: action.payload.id, name: action.payload.name, type: action.payload.type, capacity: action.payload.capacity, current: action.payload.current, degrees: action.payload.degrees, alert_threshold: action.payload.alertThreshold, notes: action.payload.notes, is_favorite: !!action.payload.isFavorite });
        break;
      case 'UPDATE_TANK': {
        const t = action.payload;
        await db.updateTank(t.id, {
          name: t.name, type: t.type, capacity: t.capacity,
          ...(action.keepLevel ? {} : { current: t.current, degrees: t.degrees }),
          alert_threshold: t.alertThreshold, notes: t.notes, is_favorite: !!t.isFavorite,
        });
        break;
      }
      case 'ADJUST_TANK_LEVELS': {
        // Atomic server-side delta (SET current = current + delta) so concurrent
        // sessions can't clobber each other.
        //
        // Chaque mouvement porte un identifiant fixé UNE fois pour l'action :
        // `adjust_tank_level_once` ignore un identifiant déjà appliqué, ce qui
        // permet de rejouer l'appel après une coupure sans retirer deux fois les
        // litres (migration 2026-11-19_tank_level_ops_idempotent.sql). Tant que
        // la migration n'est pas passée, on retombe sur `adjust_tank_level`.
        const opIds = tankOpIdsFor(action);
        for (let i = 0; i < action.payload.length; i++) {
          const d = action.payload[i];
          if (!d.tankId || !d.deltaLiters) continue;
          if (!tankOnceRpcMissing) {
            const { error } = await supabase.rpc('adjust_tank_level_once', { p_op_id: opIds[i], p_tank_id: d.tankId, p_delta: d.deltaLiters });
            if (!error) continue;
            if (!isMissingRpc(error)) throw new Error(`RPC adjust_tank_level_once: ${error.message}`);
            tankOnceRpcMissing = true;
          }
          const { error } = await supabase.rpc('adjust_tank_level', { p_tank_id: d.tankId, p_delta: d.deltaLiters });
          if (error) throw new Error(`RPC adjust_tank_level: ${error.message}`);
        }
        break;
      }
      case 'DELETE_TANK': await db.deleteTank(action.payload); break;
      case 'ADD_PERMISSION_TEMPLATE':
        await db.addPermissionTemplate({ id: action.payload.id, name: action.payload.name, role: action.payload.role, permissions: action.payload.permissions });
        break;
      case 'UPDATE_PERMISSION_TEMPLATE':
        await db.updatePermissionTemplate(action.payload.id, { name: action.payload.name, role: action.payload.role, permissions: action.payload.permissions, updated_at: new Date().toISOString() });
        break;
      case 'DELETE_PERMISSION_TEMPLATE': await db.deletePermissionTemplate(action.payload); break;
      case 'ADD_TRACK':    await db.addTrack({ id: action.payload.id, name: action.payload.name }); break;
      case 'UPDATE_TRACK': await db.updateTrack(action.payload.id, { name: action.payload.name, updated_at: new Date().toISOString() }); break;
      case 'DELETE_TRACK': await db.deleteTrack(action.payload); break;
      case 'ADD_PUMP':
        await db.addPump({ id: action.payload.id, number: action.payload.number, name: action.payload.name, tank_id: nz(action.payload.tankId), track_id: nz(action.payload.trackId), type: action.payload.type, last_index: action.payload.lastIndex, status: action.payload.status });
        break;
      case 'UPDATE_PUMP':
        await db.updatePump(action.payload.id, { number: action.payload.number, name: action.payload.name, tank_id: nz(action.payload.tankId), track_id: nz(action.payload.trackId), type: action.payload.type, last_index: action.payload.lastIndex, status: action.payload.status, current_brigade_start_index: action.payload.currentBrigadeStartIndex });
        break;
      case 'DELETE_PUMP': await db.deletePump(action.payload); break;
      case 'ADD_NOZZLE':
        await db.addNozzle({ id: action.payload.id, pump_id: action.payload.pumpId, name: action.payload.name, tank_id: nz(action.payload.tankId), last_index: action.payload.lastIndex, start_index: action.payload.startIndex, status: action.payload.status });
        break;
      case 'UPDATE_NOZZLE':
        await db.updateNozzle(action.payload.id, { name: action.payload.name, tank_id: nz(action.payload.tankId), last_index: action.payload.lastIndex, status: action.payload.status });
        break;
      case 'DELETE_NOZZLE': await db.deleteNozzle(action.payload); break;
      case 'ADD_SUPPLIER':
        await db.addSupplier({ id: action.payload.id, ref: action.payload.ref, name: action.payload.name, contact: action.payload.contact, phone: action.payload.phone, email: action.payload.email, address: action.payload.address, balance: action.payload.balance, total_purchases: action.payload.totalPurchases, nif: action.payload.nif, nis: action.payload.nis, article: action.payload.article, rc: action.payload.rc, type: action.payload.type });
        break;
      case 'UPDATE_SUPPLIER':
        await db.updateSupplier(action.payload.id, { ref: action.payload.ref, name: action.payload.name, contact: action.payload.contact, phone: action.payload.phone, email: action.payload.email, address: action.payload.address, balance: action.payload.balance, total_purchases: action.payload.totalPurchases, nif: action.payload.nif, nis: action.payload.nis, article: action.payload.article, rc: action.payload.rc, type: action.payload.type });
        break;
      case 'DELETE_SUPPLIER': await db.deleteSupplier(action.payload); break;
      case 'ADD_CLIENT':
        await db.addClient({ id: action.payload.id, name: action.payload.name, phone: action.payload.phone, cin: action.payload.cin, email: action.payload.email, address: action.payload.address, contact_person: action.payload.contactPerson, balance: action.payload.balance, debt: action.payload.debt, credit_limit: action.payload.creditLimit, payment_delay: action.payload.paymentDelay, type: action.payload.type, payment_mode: action.payload.paymentMode, nif: action.payload.nif, nis: action.payload.nis, article: action.payload.article, rc: action.payload.rc, advance_balance: action.payload.advanceBalance ?? 0, opening_debt: action.payload.openingDebt ?? 0, opening_advance: action.payload.openingAdvance ?? 0, opening_date: nz(action.payload.openingDate), opening_notes: nz(action.payload.openingNotes) });
        break;
      case 'UPDATE_CLIENT':
        await db.updateClient(action.payload.id, { name: action.payload.name, phone: action.payload.phone, cin: action.payload.cin, email: action.payload.email, address: action.payload.address, contact_person: action.payload.contactPerson, balance: action.payload.balance, debt: action.payload.debt, credit_limit: action.payload.creditLimit, payment_delay: action.payload.paymentDelay, type: action.payload.type, payment_mode: action.payload.paymentMode, nif: action.payload.nif, nis: action.payload.nis, article: action.payload.article, rc: action.payload.rc, advance_balance: action.payload.advanceBalance ?? 0, opening_debt: action.payload.openingDebt ?? 0, opening_advance: action.payload.openingAdvance ?? 0, opening_date: nz(action.payload.openingDate), opening_notes: nz(action.payload.openingNotes) });
        break;
      case 'DELETE_CLIENT': await db.deleteClient(action.payload); break;
      case 'ADD_PRODUCT':
        await db.addProduct({ id: action.payload.id, ref: action.payload.ref, name: action.payload.name, category: action.payload.category, buy_price: action.payload.buyPrice, selling_price: action.payload.sellingPrice, stock: action.payload.stock, min_stock: action.payload.minStock, barcode: action.payload.barcode, image_url: (action.payload as any).imageUrl || action.payload.image, unit: action.payload.unit, brand: action.payload.brand, brand_id: nz(action.payload.brandId), tva_rate: action.payload.tvaRate ?? 0, sell_by_details: action.payload.sellByDetails ?? false, detail_capacity: action.payload.detailCapacity ?? null, detail_unit: action.payload.detailUnit ?? null });
        break;
      case 'UPDATE_PRODUCT':
        await db.updateProduct(action.payload.id, { ref: action.payload.ref, name: action.payload.name, category: action.payload.category, buy_price: action.payload.buyPrice, selling_price: action.payload.sellingPrice, stock: action.payload.stock, min_stock: action.payload.minStock, barcode: action.payload.barcode, image_url: (action.payload as any).imageUrl || action.payload.image, unit: action.payload.unit, brand: action.payload.brand, brand_id: nz(action.payload.brandId), tva_rate: action.payload.tvaRate ?? 0, sell_by_details: action.payload.sellByDetails ?? false, detail_capacity: action.payload.detailCapacity ?? null, detail_unit: action.payload.detailUnit ?? null });
        break;
      case 'DELETE_PRODUCT': await db.deleteProduct(action.payload); break;
      case 'ADD_BRAND':    await db.addBrand({ id: action.payload.id, name: action.payload.name }); break;
      case 'UPDATE_BRAND': await db.updateBrand(action.payload.id, { name: action.payload.name }); break;
      case 'DELETE_BRAND': await db.deleteBrand(action.payload); break;
      case 'ADD_POMPISTE':
        await db.addPompiste({ id: action.payload.id, name: action.payload.name, phone: action.payload.phone, email: action.payload.email, cin: action.payload.cin, address: action.payload.address, photo_url: (action.payload as any).photoUrl, status: action.payload.status, track_id: nz(action.payload.trackId), chef_id: nz(action.payload.chefId), base_salary: action.payload.baseSalary, salary_type: nz((action.payload as any).salaryType), work_days: (action.payload as any).workDays ?? null, cnas_date: nz((action.payload as any).cnasDate), has_access: action.payload.hasAccess, username: action.payload.username, auth_user_id: action.payload.authUserId, permissions: action.payload.permissions || {}, hire_date: nz(action.payload.hireDate) });
        break;
      case 'UPDATE_POMPISTE':
        await db.updatePompiste(action.payload.id, { name: action.payload.name, phone: action.payload.phone, email: action.payload.email, cin: action.payload.cin, address: action.payload.address, photo_url: (action.payload as any).photoUrl, status: action.payload.status, track_id: nz(action.payload.trackId), chef_id: nz(action.payload.chefId), base_salary: action.payload.baseSalary, salary_type: nz((action.payload as any).salaryType), work_days: (action.payload as any).workDays ?? null, cnas_date: nz((action.payload as any).cnasDate), has_access: action.payload.hasAccess, username: action.payload.username, auth_user_id: action.payload.authUserId, permissions: action.payload.permissions || {}, hire_date: nz(action.payload.hireDate) });
        break;
      case 'DELETE_POMPISTE': await db.deletePompiste(action.payload); break;
      case 'ADD_BRIGADE_CHEF':
        await db.addBrigadeChef({ id: action.payload.id, name: action.payload.name, phone: action.payload.phone, email: action.payload.email, cin: action.payload.cin, address: action.payload.address, photo_url: (action.payload as any).photoUrl, status: action.payload.status, base_salary: action.payload.baseSalary, salary_type: nz((action.payload as any).salaryType), work_days: (action.payload as any).workDays ?? null, cnas_date: nz((action.payload as any).cnasDate), has_access: action.payload.hasAccess, username: action.payload.username, auth_user_id: action.payload.authUserId, permissions: action.payload.permissions || {}, hire_date: nz(action.payload.hireDate) });
        if (action.payload.pompisteIds?.length) await supabase.from('chef_pompiste_assignments').insert(action.payload.pompisteIds.map(pid => ({ chef_id: action.payload.id, pompiste_id: pid })));
        break;
      case 'UPDATE_BRIGADE_CHEF':
        await db.updateBrigadeChef(action.payload.id, { name: action.payload.name, phone: action.payload.phone, email: action.payload.email, cin: action.payload.cin, address: action.payload.address, photo_url: (action.payload as any).photoUrl, status: action.payload.status, base_salary: action.payload.baseSalary, salary_type: nz((action.payload as any).salaryType), work_days: (action.payload as any).workDays ?? null, cnas_date: nz((action.payload as any).cnasDate), has_access: action.payload.hasAccess, username: action.payload.username, auth_user_id: action.payload.authUserId, permissions: action.payload.permissions || {}, hire_date: nz(action.payload.hireDate) });
        if (action.payload.pompisteIds !== undefined) { await supabase.from('chef_pompiste_assignments').delete().eq('chef_id', action.payload.id); if (action.payload.pompisteIds.length) await supabase.from('chef_pompiste_assignments').insert(action.payload.pompisteIds.map(pid => ({ chef_id: action.payload.id, pompiste_id: pid }))); }
        break;
      case 'DELETE_BRIGADE_CHEF': await db.deleteBrigadeChef(action.payload); break;
      case 'ADD_GERANT':
        await db.addGerant({ id: action.payload.id, name: action.payload.name, phone: action.payload.phone, email: action.payload.email, cin: action.payload.cin, address: action.payload.address, photo_url: (action.payload as any).photoUrl, status: action.payload.status, base_salary: action.payload.baseSalary, salary_type: nz((action.payload as any).salaryType), work_days: (action.payload as any).workDays ?? null, cnas_date: nz((action.payload as any).cnasDate), has_access: action.payload.hasAccess, username: action.payload.username, auth_user_id: action.payload.authUserId, permissions: action.payload.permissions || {}, hire_date: nz(action.payload.hireDate) });
        break;
      case 'UPDATE_GERANT':
        await db.updateGerant(action.payload.id, { name: action.payload.name, phone: action.payload.phone, email: action.payload.email, cin: action.payload.cin, address: action.payload.address, photo_url: (action.payload as any).photoUrl, status: action.payload.status, base_salary: action.payload.baseSalary, salary_type: nz((action.payload as any).salaryType), work_days: (action.payload as any).workDays ?? null, cnas_date: nz((action.payload as any).cnasDate), has_access: action.payload.hasAccess, username: action.payload.username, auth_user_id: action.payload.authUserId, permissions: action.payload.permissions || {}, hire_date: nz(action.payload.hireDate) });
        break;
      case 'DELETE_GERANT': await db.deleteGerant(action.payload); break;
      case 'ADD_MAGASIN_WORKER':
        await db.addMagasinWorker({ id: action.payload.id, name: action.payload.name, phone: action.payload.phone, email: action.payload.email, cin: action.payload.cin, address: action.payload.address, photo_url: (action.payload as any).photoUrl, status: action.payload.status, base_salary: action.payload.baseSalary, salary_type: nz((action.payload as any).salaryType), work_days: (action.payload as any).workDays ?? null, cnas_date: nz((action.payload as any).cnasDate), has_access: action.payload.hasAccess, username: action.payload.username, auth_user_id: action.payload.authUserId, permissions: action.payload.permissions || {}, hire_date: nz(action.payload.hireDate) });
        break;
      case 'UPDATE_MAGASIN_WORKER':
        await db.updateMagasinWorker(action.payload.id, { name: action.payload.name, phone: action.payload.phone, email: action.payload.email, cin: action.payload.cin, address: action.payload.address, photo_url: (action.payload as any).photoUrl, status: action.payload.status, base_salary: action.payload.baseSalary, salary_type: nz((action.payload as any).salaryType), work_days: (action.payload as any).workDays ?? null, cnas_date: nz((action.payload as any).cnasDate), has_access: action.payload.hasAccess, username: action.payload.username, auth_user_id: action.payload.authUserId, permissions: action.payload.permissions || {}, hire_date: nz(action.payload.hireDate) });
        break;
      case 'DELETE_MAGASIN_WORKER': await db.deleteMagasinWorker(action.payload); break;
      case 'ADD_BRIGADE': {
        const b = action.payload;
        await db.addBrigade({ id: b.id, date: b.date, shift: b.shift, chef_id: nz(b.chefId), status: b.status, start_timestamp: b.startTimestamp, end_timestamp: b.endTimestamp, start_time: b.startTime, end_time: b.endTime, start_datetime: nz(b.startDatetime), end_datetime: nz(b.endDatetime), is_active: b.isActive, notes: b.notes, start_indices: b.startIndices || {}, end_indices: b.endIndices || {}, start_tank_levels: b.startTankLevels || {}, end_tank_levels: b.endTankLevels || {}, pompiste_data: b.pompisteData || {}, pompiste_assignments: b.pompisteAssignments || [], start_nozzle_indices: b.startNozzleIndices || {}, end_nozzle_indices: b.endNozzleIndices || {}, active_nozzle_ids: b.activeNozzleIds || [], can_reactivate: b.canReactivate ?? false, pompiste_pump_assignments: b.pompistePumpAssignments || [], versements: b.versements || [] });
        if (b.pompisteIds?.length) await supabase.from('brigade_pompiste_assignments').insert(b.pompisteIds.map(pid => ({ brigade_id: b.id, pompiste_id: pid })));
        break;
      }
      case 'UPDATE_BRIGADE': {
        const b = action.payload;
        await db.updateBrigade(b.id, { date: b.date, shift: b.shift, chef_id: nz(b.chefId), status: b.status, start_timestamp: b.startTimestamp, end_timestamp: b.endTimestamp, start_time: b.startTime, end_time: b.endTime, start_datetime: nz(b.startDatetime), end_datetime: nz(b.endDatetime), is_active: b.isActive, notes: b.notes, printed_at: b.printedAt, start_indices: b.startIndices || {}, end_indices: b.endIndices || {}, start_tank_levels: b.startTankLevels || {}, end_tank_levels: b.endTankLevels || {}, pompiste_data: b.pompisteData || {}, pompiste_assignments: b.pompisteAssignments || [], start_nozzle_indices: b.startNozzleIndices || {}, end_nozzle_indices: b.endNozzleIndices || {}, active_nozzle_ids: b.activeNozzleIds || [], can_reactivate: b.canReactivate ?? false, pompiste_pump_assignments: b.pompistePumpAssignments || [], versements: b.versements || [] });
        if (b.pompisteIds) { await supabase.from('brigade_pompiste_assignments').delete().eq('brigade_id', b.id); if (b.pompisteIds.length) await supabase.from('brigade_pompiste_assignments').insert(b.pompisteIds.map(pid => ({ brigade_id: b.id, pompiste_id: pid }))); }
        break;
      }
      case 'DELETE_BRIGADE':
        await cleanBrigadeDependencies(action.payload);
        await db.deleteBrigade(action.payload);
        break;
      case 'UPDATE_BRIGADE_STATUS': await db.updateBrigade(action.payload.brigadeId, { is_active: action.payload.isActive, status: action.payload.status }); break;
      case 'ADD_BRIGADE_DECALAGE_ALERT': {
        const al = action.payload;
        // Use upsert with ignoreDuplicates to avoid 409 conflicts when the same alert is re-dispatched
        await supabase.from('brigade_decalage_alerts').upsert({
          id: al.id, brigade_id: nz(al.brigadeId), brigade_date: al.brigadeDate,
          start_datetime: nz(al.startDatetime), end_datetime: nz(al.endDatetime),
          chef_id: nz(al.chefId), chef_name: al.chefName,
          alert_type: al.alertType, tank_id: nz(al.tankId), tank_name: al.tankName,
          pompiste_id: nz(al.pompisteId), pompiste_name: al.pompisteName,
          decalage_liters: al.decalageLiters, decalage_amount: al.decalageAmount,
          workers_info: al.workersInfo || [], is_dismissed: al.isDismissed,
          created_at: al.createdAt,
        }, { onConflict: 'id', ignoreDuplicates: true });
        break;
      }
      case 'DISMISS_BRIGADE_DECALAGE_ALERT':
        await supabase.from('brigade_decalage_alerts').update({ is_dismissed: true }).eq('id', action.payload);
        break;
      case 'DELETE_BRIGADE_DECALAGE_ALERTS_BY_BRIGADE':
        await supabase.from('brigade_decalage_alerts').delete().eq('brigade_id', action.payload);
        break;
      case 'ADD_BRIGADE_ACCOUNTING': {
        const a = action.payload;
        // Use upsert to handle FK race condition: brigade INSERT may not be committed
        // yet when accounting INSERT fires. Upsert retries gracefully and also prevents
        // duplicate-key errors on double-submission.
        const accountingRow = { id: a.id, brigade_id: a.brigadeId, total_due: a.totalDue, cash_received: a.cashReceived, rest: a.rest, tank_summary: a.tankSummary || [], nozzle_summary: a.nozzleSummary || [], decalage_summary: a.decalageSummary || {}, cuve_verifications: a.cuveVerifications || {}, nozzle_verifications: a.nozzleVerifications || {}, rest_assigned_worker_type: nz(a.restAssignedWorkerType), rest_assigned_worker_id: nz(a.restAssignedWorkerId), rest_assigned_amount: a.restAssignedAmount || 0, status: a.status, created_by: a.createdBy, pompiste_summary: a.pompisteSummary || {} };
        // Retry up to 3 times with exponential back-off to handle the brigade FK race
        let lastErr: Error | null = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (attempt > 0) await new Promise(r => setTimeout(r, 300 * attempt));
          const { error: accErr } = await supabase.from('brigade_accounting').upsert(accountingRow, { onConflict: 'id' });
          if (!accErr) { lastErr = null; break; }
          lastErr = new Error(`INSERT brigade_accounting: ${accErr.message}`);
        }
        if (lastErr) throw lastErr;
        if (a.justifications?.length) await Promise.all(a.justifications.map(j => {
          const isTPE = j.justificationType === 'TAG' || j.justificationType === 'TPE';
          return db.addBrigadeAccountingJustification({
            id: j.id,
            accounting_id: a.id,
            // For TAG/TPE there is no client — skip client_id so the (nullable) column stays null
            ...(isTPE ? {} : { client_id: nz(j.clientId) }),
            amount: j.amount,
            client_type: j.clientType,
            payment_mode: j.paymentMode,
            notes: j.notes,
            justification_type: j.justificationType || 'CLIENT', bank_account_id: nz(j.bankAccountId),
            client_name: nz(j.clientName),
            expense_category: nz(j.expenseCategory),
            fuel_type: nz(j.fuelType),
            liters: j.liters || 0,
            price_per_liter: j.pricePerLiter || 0,
            track_id: nz(j.trackId),
            pompiste_id: nz(j.pompisteId),
          });
        }));
        // Save any TAG/TPE justifications as tpe_transactions rows (Caisse TPE)
        {
          const tpeJustifs = a.justifications?.filter(j => j.justificationType === 'TAG' || j.justificationType === 'TPE') || [];
          if (tpeJustifs.length) {
            await Promise.all(tpeJustifs.map(j =>
              supabase.from('tpe_transactions').insert({
                id: j.id,
                brigade_id: a.brigadeId,
                accounting_id: a.id,
                date: new Date().toISOString().split('T')[0],
                mode: j.justificationType,
                client_name: nz(j.clientName),
                client_id: nz(j.clientId),
                fuel_type: j.fuelType,
                liters: j.liters || 0,
                price_per_liter: j.pricePerLiter || 0,
                amount: j.amount,
                track_id: nz(j.trackId),
                pompiste_id: nz(j.pompisteId),
              })
            ));
          }
        }
        // Save décalage history entries for each pompiste that has a décalage
        if (a.decalageSummary && Object.keys(a.decalageSummary).length > 0) {
          const decalagePromises = Object.entries(a.decalageSummary).map(([pompisteId, d]: [string, any]) => {
            if (Math.abs(d.money) < 0.01) return Promise.resolve();
            return db.addDecalageHistory({
              id: newId(),
              pompiste_id: pompisteId,
              brigade_id: a.brigadeId,
              date: new Date().toISOString().split('T')[0],
              amount: Math.abs(d.money),
              type: d.money < 0 ? 'BONUS' : 'RETENUE',
            });
          });
          // Also save rest-assigned worker décalage if present (skip chefs — no FK in pompiste_decalage_history)
          if (a.restAssignedWorkerId && Math.abs(a.restAssignedAmount || 0) > 0.01 && a.restAssignedWorkerType !== 'chef_brigade') {
            decalagePromises.push(
              db.addDecalageHistory({
                id: newId(),
                pompiste_id: a.restAssignedWorkerId,
                brigade_id: a.brigadeId,
                date: new Date().toISOString().split('T')[0],
                amount: Math.abs(a.restAssignedAmount || 0),
                type: (a.rest || 0) < 0 ? 'BONUS' : 'RETENUE',
              })
            );
          }
          await Promise.allSettled(decalagePromises);
        }
        break;
      }
      case 'UPDATE_BRIGADE_ACCOUNTING': {
        const a = action.payload;
        await db.updateBrigadeAccounting(a.id, { brigade_id: a.brigadeId, total_due: a.totalDue, cash_received: a.cashReceived, rest: a.rest, tank_summary: a.tankSummary || [], nozzle_summary: a.nozzleSummary || [], decalage_summary: a.decalageSummary || {}, cuve_verifications: a.cuveVerifications || {}, nozzle_verifications: a.nozzleVerifications || {}, rest_assigned_worker_type: nz(a.restAssignedWorkerType), rest_assigned_worker_id: nz(a.restAssignedWorkerId), rest_assigned_amount: a.restAssignedAmount || 0, status: a.status, created_by: a.createdBy, pompiste_summary: a.pompisteSummary || {} });
        // Re-sync justifications for this accounting (delete old, then re-insert)
        await supabase.from('brigade_accounting_justifications').delete().eq('accounting_id', a.id);
        if (a.justifications?.length) await Promise.all(a.justifications.map(j => {
          const isTPE = j.justificationType === 'TAG' || j.justificationType === 'TPE';
          return db.addBrigadeAccountingJustification({
            id: j.id,
            accounting_id: a.id,
            // For TAG/TPE there is no client — skip client_id so the (nullable) column stays null
            ...(isTPE ? {} : { client_id: nz(j.clientId) }),
            amount: j.amount,
            client_type: j.clientType,
            payment_mode: j.paymentMode,
            notes: j.notes,
            justification_type: j.justificationType || 'CLIENT', bank_account_id: nz(j.bankAccountId),
            client_name: nz(j.clientName),
            expense_category: nz(j.expenseCategory),
            fuel_type: nz(j.fuelType),
            liters: j.liters || 0,
            price_per_liter: j.pricePerLiter || 0,
            track_id: nz(j.trackId),
            pompiste_id: nz(j.pompisteId),
          });
        }));
        // Re-sync TAG/TPE transactions for this accounting (delete old, then re-insert)
        await supabase.from('tpe_transactions').delete().eq('accounting_id', a.id);
        {
          const tpeJustifs = a.justifications?.filter(j => j.justificationType === 'TAG' || j.justificationType === 'TPE') || [];
          if (tpeJustifs.length) {
            await Promise.all(tpeJustifs.map(j =>
              supabase.from('tpe_transactions').insert({
                id: j.id,
                brigade_id: a.brigadeId,
                accounting_id: a.id,
                date: new Date().toISOString().split('T')[0],
                mode: j.justificationType,
                client_name: nz(j.clientName),
                client_id: nz(j.clientId),
                fuel_type: j.fuelType,
                liters: j.liters || 0,
                price_per_liter: j.pricePerLiter || 0,
                amount: j.amount,
                track_id: nz(j.trackId),
                pompiste_id: nz(j.pompisteId),
              })
            ));
          }
        }
        // Re-sync décalage history for this brigade (delete old, then re-insert)
        await supabase.from('pompiste_decalage_history').delete().eq('brigade_id', a.brigadeId);
        if (a.decalageSummary && Object.keys(a.decalageSummary).length > 0) {
          const decalagePromises = Object.entries(a.decalageSummary).map(([pompisteId, d]: [string, any]) => {
            if (Math.abs(d.money) < 0.01) return Promise.resolve();
            return db.addDecalageHistory({
              id: newId(),
              pompiste_id: pompisteId,
              brigade_id: a.brigadeId,
              date: new Date().toISOString().split('T')[0],
              amount: Math.abs(d.money),
              type: d.money < 0 ? 'BONUS' : 'RETENUE',
            });
          });
          if (a.restAssignedWorkerId && Math.abs(a.restAssignedAmount || 0) > 0.01 && a.restAssignedWorkerType !== 'chef_brigade') {
            decalagePromises.push(
              db.addDecalageHistory({
                id: newId(),
                pompiste_id: a.restAssignedWorkerId,
                brigade_id: a.brigadeId,
                date: new Date().toISOString().split('T')[0],
                amount: Math.abs(a.restAssignedAmount || 0),
                type: (a.rest || 0) < 0 ? 'BONUS' : 'RETENUE',
              })
            );
          }
          await Promise.allSettled(decalagePromises);
        }
        break;
      }
      case 'ADD_FUEL_SALE':
        await db.addFuelSale({ id: action.payload.id, date: action.payload.date, pump_id: action.payload.pumpId, liters: action.payload.liters, price_per_liter: action.payload.pricePerLiter, total: action.payload.total, payment_mode: action.payload.paymentMode, client_id: nz(action.payload.clientId), bon_number: action.payload.bonNumber, bon_photo_url: (action.payload as any).bonPhotoUrl || action.payload.bonPhoto, pompiste_id: nz(action.payload.pompisteId), brigade_id: nz(action.payload.brigadeId) });
        break;
      case 'UPDATE_FUEL_SALE':
        await db.updateFuelSale(action.payload.id, { pump_id: action.payload.pumpId, liters: action.payload.liters, price_per_liter: action.payload.pricePerLiter, total: action.payload.total, payment_mode: action.payload.paymentMode, client_id: nz(action.payload.clientId), bon_number: action.payload.bonNumber, bon_photo_url: (action.payload as any).bonPhotoUrl });
        break;
      case 'DELETE_FUEL_SALE': await db.deleteFuelSale(action.payload); break;
      case 'ADD_SHOP_SALE': {
        const s = action.payload;
        await db.addShopSale({ id: s.id, date: s.date, client_id: nz(s.clientId), seller_id: nz(s.sellerId), subtotal: s.subtotal, tva_amount: s.tvaAmount ?? 0, total: s.total, payment_mode: s.paymentMode, cheque_number: s.chequeNumber, bon_number: s.bonNumber, bon_photo_url: (s as any).bonPhotoUrl, amount_paid: s.amountPaid ?? 0, rest: s.rest ?? 0, status: s.status, notes: s.notes, invoice_image_url: s.invoiceImageUrl ?? null });
        if (s.items?.length) await db.addShopSaleItems(s.items.map(i => ({ sale_id: s.id, product_id: i.productId, product_name: i.productName, quantity: i.quantity, price: i.price, tva: i.tva ?? 0 })));
        break;
      }
      case 'UPDATE_SHOP_SALE':
        await db.updateShopSale(action.payload.id, { subtotal: action.payload.subtotal, tva_amount: action.payload.tvaAmount, total: action.payload.total, payment_mode: action.payload.paymentMode, amount_paid: action.payload.amountPaid, rest: action.payload.rest, status: action.payload.status, notes: action.payload.notes, printed_at: action.payload.printedAt });
        break;
      case 'DELETE_SHOP_SALE': await db.deleteShopSale(action.payload); break;
      case 'ADD_DELIVERY_NOTE': {
        const d = action.payload;
        await db.addDeliveryNote({ id: d.id, date: d.date, supplier_id: nz(d.supplierId), tank_id: nz(d.tankId), liters: d.liters, price_per_liter: d.pricePerLiter, status: d.status, total: d.total, expiry_date: nz(d.expiryDate), bl_number: d.blNumber ?? null, bl_date: nz(d.blDate), creation_date: nz(d.creationDate), immatriculation: d.immatriculation ?? null, driver_id: nz(d.driverId) });
        if (d.items?.length) {
          const { error: itemsErr } = await supabase.from('delivery_note_items').insert(d.items.map(it => ({ id: it.id, delivery_note_id: d.id, tank_id: nz(it.tankId), liters: it.liters, price_per_liter: it.pricePerLiter, total: it.total })));
          if (itemsErr) throw new Error(`INSERT delivery_note_items: ${itemsErr.message}`);
        }
        if (d.photos?.length) for (const url of d.photos) await db.addDeliveryNotePhoto({ delivery_note_id: d.id, photo_url: url });
        if (d.payments?.length) for (const p of d.payments) await db.addDeliveryNotePayment({ id: p.id, delivery_note_id: d.id, date: p.date, amount: p.amount, mode: p.mode, receipt_number: p.receiptNumber, receipt_photo_url: p.receiptPhoto });
        break;
      }
      case 'UPDATE_DELIVERY_NOTE': {
        const d = action.payload;
        await db.updateDeliveryNote(d.id, { date: d.date, supplier_id: nz(d.supplierId), tank_id: nz(d.tankId), liters: d.liters, price_per_liter: d.pricePerLiter, status: d.status, total: d.total, expiry_date: nz(d.expiryDate), bl_number: d.blNumber ?? null, bl_date: nz(d.blDate), creation_date: nz(d.creationDate), immatriculation: d.immatriculation ?? null, driver_id: nz(d.driverId) });
        {
          const { error: delErr } = await supabase.from('delivery_note_items').delete().eq('delivery_note_id', d.id);
          if (delErr) throw new Error(`DELETE delivery_note_items: ${delErr.message}`);
        }
        if (d.items?.length) {
          const { error: insErr } = await supabase.from('delivery_note_items').insert(d.items.map(it => ({ id: it.id, delivery_note_id: d.id, tank_id: nz(it.tankId), liters: it.liters, price_per_liter: it.pricePerLiter, total: it.total })));
          if (insErr) throw new Error(`INSERT delivery_note_items: ${insErr.message}`);
        }
        // Re-sync photos so newly-attached scans persist on edit
        await supabase.from('delivery_note_photos').delete().eq('delivery_note_id', d.id);
        if (d.photos?.length) for (const url of d.photos) await db.addDeliveryNotePhoto({ delivery_note_id: d.id, photo_url: url });
        break;
      }
      case 'DELETE_DELIVERY_NOTE': await db.deleteDeliveryNote(action.payload); break;
      case 'ADD_FUEL_INVOICE': {
        const fi = action.payload;
        await supabase.from('fuel_invoices').insert({
          id: fi.id, invoice_number: fi.invoiceNumber, invoice_date: fi.invoiceDate,
          creation_date: fi.creationDate, reception_date: nz(fi.receptionDate),
          tva_active: fi.tvaActive, tva_rate: fi.tvaRate, subtotal: fi.subtotal,
          tva_amount: fi.tvaAmount, total: fi.total, amount_paid: fi.amountPaid,
          rest: fi.rest, status: fi.status, appointment_date: nz(fi.appointmentDate),
          appointment_amount: fi.appointmentAmount ?? null, appointment_notes: fi.appointmentNotes ?? null,
          invoice_image_url: fi.invoiceImageUrl ?? null, notes: fi.notes ?? null
        });
        if (fi.deliveryNoteIds.length > 0) {
          await supabase.from('fuel_invoice_bls').insert(
            fi.deliveryNoteIds.map(dnId => ({ invoice_id: fi.id, delivery_note_id: dnId }))
          );
        }
        break;
      }
      case 'UPDATE_FUEL_INVOICE': {
        const ufi = action.payload;
        await supabase.from('fuel_invoices').update({
          invoice_number: ufi.invoiceNumber, invoice_date: ufi.invoiceDate,
          reception_date: nz(ufi.receptionDate), tva_active: ufi.tvaActive, tva_rate: ufi.tvaRate,
          subtotal: ufi.subtotal, tva_amount: ufi.tvaAmount, total: ufi.total,
          amount_paid: ufi.amountPaid, rest: ufi.rest, status: ufi.status,
          appointment_date: nz(ufi.appointmentDate), appointment_amount: ufi.appointmentAmount ?? null,
          appointment_notes: ufi.appointmentNotes ?? null,
          invoice_image_url: ufi.invoiceImageUrl ?? null, notes: ufi.notes ?? null, updated_at: new Date().toISOString()
        }).eq('id', ufi.id);
        await supabase.from('fuel_invoice_bls').delete().eq('invoice_id', ufi.id);
        if (ufi.deliveryNoteIds.length > 0) {
          await supabase.from('fuel_invoice_bls').insert(
            ufi.deliveryNoteIds.map(dnId => ({ invoice_id: ufi.id, delivery_note_id: dnId }))
          );
        }
        break;
      }
      case 'DELETE_FUEL_INVOICE':
        await supabase.from('fuel_invoices').delete().eq('id', action.payload);
        break;
      case 'ADD_FUEL_RECEIPT': {
        const fr = action.payload;
        await supabase.from('fuel_receipts').insert({
          id: fr.id, receipt_number: fr.receiptNumber, receipt_date: fr.receiptDate,
          creation_date: fr.creationDate, total_invoiced: fr.totalInvoiced,
          amount_paid: fr.amountPaid, rest: fr.rest, is_debt_payment: fr.isDebtPayment,
          receipt_image_url: fr.receiptImageUrl ?? null, notes: fr.notes ?? null
        });
        if (fr.invoiceIds.length > 0) {
          await supabase.from('fuel_receipt_invoices').insert(
            fr.invoiceIds.map(invId => ({ receipt_id: fr.id, invoice_id: invId, amount: fr.amountPaid / fr.invoiceIds.length }))
          );
        }
        break;
      }
      case 'UPDATE_FUEL_RECEIPT': {
        const ufr = action.payload;
        await supabase.from('fuel_receipts').update({
          receipt_number: ufr.receiptNumber, receipt_date: ufr.receiptDate,
          total_invoiced: ufr.totalInvoiced, amount_paid: ufr.amountPaid, rest: ufr.rest,
          is_debt_payment: ufr.isDebtPayment, receipt_image_url: ufr.receiptImageUrl ?? null,
          notes: ufr.notes ?? null, updated_at: new Date().toISOString()
        }).eq('id', ufr.id);
        await supabase.from('fuel_receipt_invoices').delete().eq('receipt_id', ufr.id);
        if (ufr.invoiceIds.length > 0) {
          await supabase.from('fuel_receipt_invoices').insert(
            ufr.invoiceIds.map(invId => ({ receipt_id: ufr.id, invoice_id: invId, amount: ufr.amountPaid }))
          );
        }
        break;
      }
      case 'DELETE_FUEL_RECEIPT':
        await supabase.from('fuel_receipts').delete().eq('id', action.payload);
        break;
      case 'ADD_PURCHASE': {
        const p = action.payload;
        await db.addPurchase({ id: p.id, date: p.date, supplier_id: nz(p.supplierId), invoice_number: p.invoiceNumber, due_date: nz(p.dueDate), driver_id: nz(p.driverId), total: p.total, amount_paid: p.amountPaid, rest: p.rest, status: p.status, payment_mode: p.paymentMode, cheque_number: p.chequeNumber, linked_delivery_note_id: nz(p.linkedDeliveryNoteId), notes: p.notes, type: p.type, tva_rate: p.tvaRate ?? 0, tva_active: p.tvaActive ?? false, tank_id: nz(p.tankId), receipt_photo_url: p.receiptPhoto, bl_number: nz(p.blNumber), discount_type: nz(p.discountType), discount_value: p.discountValue ?? 0, discount_amount: p.discountAmount ?? 0, subtotal: p.subtotal ?? 0, tva_amount: p.tvaAmount ?? 0, appointment_active: p.appointmentActive ?? false, appointment_date: nz(p.appointmentDate), appointment_amount: p.appointmentAmount ?? null, appointment_notes: nz(p.appointmentNotes), appointment_paid: p.appointmentPaid ?? false, appointment_paid_at: nz(p.appointmentPaidAt) });
        if (p.items?.length) await db.addPurchaseItems(p.items.map(i => ({ purchase_id: p.id, product_id: nz(i.productId), product_name: i.productName, quantity: i.quantity, buy_price: i.buyPrice, selling_price: i.sellingPrice, min_stock: i.minStock, unit: i.unit, total: i.total, tank_id: nz(i.tankId), tva_active: i.tvaActive ?? false, tva_rate: i.tvaRate ?? 0 })));
        if (p.payments?.length) for (const pay of p.payments) await db.addPurchasePayment({ id: pay.id, purchase_id: p.id, date: pay.date, amount: pay.amount, mode: pay.mode, cheque_number: pay.chequeNumber, bordereau_number: nz(pay.bordereauNumber), account_id: nz(pay.accountId), notes: pay.notes });
        break;
      }
      case 'UPDATE_PURCHASE':
        {
          const p = action.payload;
          await db.updatePurchase(p.id, { date: p.date, supplier_id: nz(p.supplierId), invoice_number: p.invoiceNumber, total: p.total, amount_paid: p.amountPaid, rest: p.rest, status: p.status, payment_mode: p.paymentMode, cheque_number: p.chequeNumber, notes: p.notes, receipt_photo_url: p.receiptPhoto, bl_number: nz(p.blNumber), discount_type: nz(p.discountType), discount_value: p.discountValue ?? 0, discount_amount: p.discountAmount ?? 0, subtotal: p.subtotal ?? 0, tva_amount: p.tvaAmount ?? 0, tva_active: p.tvaActive ?? false, tva_rate: p.tvaRate ?? 0, appointment_active: p.appointmentActive ?? false, appointment_date: nz(p.appointmentDate), appointment_amount: p.appointmentAmount ?? null, appointment_notes: nz(p.appointmentNotes), appointment_paid: p.appointmentPaid ?? false, appointment_paid_at: nz(p.appointmentPaidAt) });
          // Lines and payment methods are rewritten wholesale: without this an
          // edit kept the ORIGINAL rows in Supabase, so any payment method or
          // cuve line added while editing disappeared on the next reload.
          await db.deletePurchaseItems(p.id);
          if (p.items?.length) await db.addPurchaseItems(p.items.map(i => ({ purchase_id: p.id, product_id: nz(i.productId), product_name: i.productName, quantity: i.quantity, buy_price: i.buyPrice, selling_price: i.sellingPrice, min_stock: i.minStock, unit: i.unit, total: i.total, tank_id: nz(i.tankId), tva_active: i.tvaActive ?? false, tva_rate: i.tvaRate ?? 0 })));
          await db.deletePurchasePayments(p.id);
          if (p.payments?.length) await db.addPurchasePayments(p.payments.map(pay => ({ id: pay.id, purchase_id: p.id, date: pay.date, amount: pay.amount, mode: pay.mode, cheque_number: pay.chequeNumber, bordereau_number: nz(pay.bordereauNumber), account_id: nz(pay.accountId), notes: pay.notes })));
        }
        break;
      case 'DELETE_PURCHASE': await db.deletePurchase(action.payload); break;
      case 'ADD_EXPENSE':
        await db.addExpense({ id: action.payload.id, date: action.payload.date, category: action.payload.category, amount: action.payload.amount, description: action.payload.description, payment_mode: action.payload.paymentMode, cheque_number: action.payload.chequeNumber, bordereau_number: nz(action.payload.bordereauNumber), account_id: nz(action.payload.accountId), part: expensePartOf(action.payload), paid_by: action.payload.paidBy, recipient: action.payload.recipient, status: action.payload.status, receipt_url: (action.payload as any).receiptUrl || action.payload.receipt, created_by: nz(action.payload.createdBy), brigade_id: nz(action.payload.brigadeId), brigade_justification_id: nz(action.payload.brigadeJustificationId), pompiste_id: nz(action.payload.pompisteId) });
        break;
      case 'UPDATE_EXPENSE':
        await db.updateExpense(action.payload.id, { date: action.payload.date, category: action.payload.category, amount: action.payload.amount, description: action.payload.description, payment_mode: action.payload.paymentMode, cheque_number: action.payload.chequeNumber, bordereau_number: nz(action.payload.bordereauNumber), account_id: nz(action.payload.accountId), part: expensePartOf(action.payload), paid_by: action.payload.paidBy, recipient: action.payload.recipient, status: action.payload.status, receipt_url: (action.payload as any).receiptUrl, brigade_id: nz(action.payload.brigadeId), brigade_justification_id: nz(action.payload.brigadeJustificationId), pompiste_id: nz(action.payload.pompisteId) });
        break;
      case 'DELETE_EXPENSE': await db.deleteExpense(action.payload); break;

      // ── Treasury ──────────────────────────────────────────────────────
      case 'ADD_BANK_ACCOUNT': {
        const b = action.payload;
        await db.addBankAccount({ id: b.id, name: b.name, account_number: nz(b.accountNumber), initial_balance: b.initialBalance, balance: b.balance, notes: nz(b.notes) });
        break;
      }
      case 'UPDATE_BANK_ACCOUNT': {
        const b = action.payload;
        await db.updateBankAccount(b.id, { name: b.name, account_number: nz(b.accountNumber), initial_balance: b.initialBalance, balance: b.balance, notes: nz(b.notes) });
        break;
      }
      case 'DELETE_BANK_ACCOUNT':
        // Ledger lines referencing the account go with it (see ON DELETE CASCADE
        // in the migration); the reducer already dropped them locally.
        await db.deleteBankAccount(action.payload);
        break;
      case 'ADD_TREASURY_TX':
        await db.addTreasuryTransaction(treasuryTxToRow(action.payload));
        break;
      case 'UPDATE_TREASURY_TX': {
        const { id, ...rest } = treasuryTxToRow(action.payload);
        await db.updateTreasuryTransaction(id, rest);
        break;
      }
      case 'DELETE_TREASURY_TX':
        await db.deleteTreasuryTransaction(action.payload);
        break;

      case 'ADD_INVENTORY':
      case 'SAVE_INVENTORY':
        await db.addInventory({ id: action.payload.id, name: action.payload.name, description: action.payload.description, date: action.payload.date, user_name: action.payload.user, type: action.payload.type, status: action.payload.status, fuel_gaps: action.payload.fuelGaps, pump_index_gaps: action.payload.pumpIndexGaps || [], product_gaps: action.payload.productGaps, adjustment_reason: action.payload.adjustmentReason, adjusted_at: nz(action.payload.adjustedAt) });
        break;
      case 'UPDATE_INVENTORY':
        await db.updateInventory(action.payload.id, { name: action.payload.name, status: action.payload.status, fuel_gaps: action.payload.fuelGaps, pump_index_gaps: action.payload.pumpIndexGaps || [], product_gaps: action.payload.productGaps, adjustment_reason: action.payload.adjustmentReason, adjusted_at: nz(action.payload.adjustedAt) });
        break;
      case 'DELETE_INVENTORY': await db.deleteInventory(action.payload); break;
      case 'ADD_DAILY_REPORT':
        await db.addDailyReport({ id: action.payload.id, date: action.payload.date, fuel_revenue: action.payload.fuelRevenue, shop_revenue: action.payload.shopRevenue, total_expenses: action.payload.totalExpenses, cash_to_deposit: action.payload.cashToDeposit, tank_variations: action.payload.tankVariations, brigade_ids: action.payload.brigadeIds });
        break;
      case 'SET_SETTINGS':
        await db.saveSettings({ name: action.payload.name, logo_url: (action.payload as any).logoUrl || action.payload.logo, address: action.payload.address, phone: action.payload.phone, email: action.payload.email, fiscal_id: action.payload.fiscalId, rc: action.payload.rc, fuel_prices: action.payload.fuelPrices, fuel_buy_prices: action.payload.fuelBuyPrices || emptySettings.fuelBuyPrices, conversion_tables: action.payload.conversionTables, product_categories: action.payload.productCategories, expense_categories: action.payload.expenseCategories, product_units: action.payload.productUnits || DEFAULT_PRODUCT_UNITS, decalage_positif_actif: action.payload.decalagePositifActif, decalage_negatif_actif: action.payload.decalageNegatifActif, decalage_positif_seuil: action.payload.decalagePositifSeuil ?? 0, decalage_negatif_seuil: action.payload.decalageNegatifSeuil ?? 0 });
        break;
      case 'UPDATE_WORKER_ACOMPTE':
        await db.addWorkerAcompte({ id: action.payload.acompte.id, worker_type: action.payload.workerType, worker_id: action.payload.workerId, date: action.payload.acompte.date, amount: action.payload.acompte.amount, description: action.payload.acompte.description, is_paid: action.payload.acompte.isPaid, month_paid: action.payload.acompte.monthPaid });
        break;
      case 'UPDATE_WORKER_ABSENCE':
        await db.addWorkerAbsence({ id: action.payload.absence.id, worker_type: action.payload.workerType, worker_id: action.payload.workerId, date: action.payload.absence.date, cost: action.payload.absence.cost, description: action.payload.absence.description, is_paid: action.payload.absence.isPaid, month_paid: action.payload.absence.monthPaid });
        break;
      case 'ADD_WORKER_PAYMENT':
        await db.addWorkerPaymentRecord({ id: action.payload.payment.id, worker_type: action.payload.workerType, worker_id: action.payload.workerId, month: action.payload.payment.month, base_salary: action.payload.payment.baseSalary, total_acomptes: action.payload.payment.totalAcomptes, total_absences: action.payload.payment.totalAbsences, bonus_decalage: action.payload.payment.bonusDecalage ?? 0, retenue_decalage: action.payload.payment.retenueDecalage ?? 0, net_salary: action.payload.payment.netSalary, payment_date: action.payload.payment.paymentDate, payment_mode: action.payload.payment.paymentMode, cheque_number: action.payload.payment.chequeNumber, notes: action.payload.payment.notes, is_paid: action.payload.payment.isPaid, paid_days: action.payload.payment.paidDays ?? null, paid_months: action.payload.payment.paidMonths ?? null, decalage_ids: action.payload.payment.decalageIds ?? null, prime_type: nz(action.payload.payment.primeType), prime_value: action.payload.payment.primeValue ?? null, prime_amount: action.payload.payment.primeAmount ?? null });
        break;
      case 'DELETE_WORKER_ACOMPTE': await db.deleteWorkerAcompte(action.payload.acompteId); break;
      case 'DELETE_WORKER_ABSENCE': await db.deleteWorkerAbsence(action.payload.absenceId); break;
      case 'DELETE_WORKER_PAYMENT': await db.deleteWorkerPaymentRecord(action.payload.paymentId); break;
      case 'MARK_PAYMENT_PAID': await db.markPaymentPaid(action.payload.paymentId); break;
      case 'ADD_SUPPLIER_APPOINTMENT':
        await db.addSupplierAppointment({ id: action.payload.appointment.id, supplier_id: action.payload.supplierId, purchase_id: nz(action.payload.appointment.purchaseId), date: action.payload.appointment.date, amount: action.payload.appointment.amount, notes: action.payload.appointment.notes, is_paid: action.payload.appointment.isPaid });
        break;
      case 'ADD_SUPPLIER_PAYMENT':
        await db.addSupplierDebtPayment({ id: action.payload.payment.id, supplier_id: action.payload.supplierId, purchase_id: nz(action.payload.payment.purchaseId), delivery_note_id: nz(action.payload.payment.deliveryNoteId), date: action.payload.payment.date, amount: action.payload.payment.amount, total_due: action.payload.payment.totalDue, rest: action.payload.payment.rest, payment_mode: action.payload.payment.paymentMode, cheque_number: action.payload.payment.chequeNumber, notes: action.payload.payment.notes });
        break;
      case 'ADD_CLIENT_APPOINTMENT':
        await db.addClientAppointment({ id: action.payload.appointment.id, client_id: action.payload.clientId, sale_id: nz(action.payload.appointment.saleId), date: action.payload.appointment.date, amount: action.payload.appointment.amount, notes: action.payload.appointment.notes, is_paid: action.payload.appointment.isPaid });
        break;
      case 'ADD_CLIENT_PAYMENT':
        await db.addClientTransaction({ id: action.payload.payment.id, client_id: action.payload.clientId, date: action.payload.payment.date, type: action.payload.payment.type, amount: action.payload.payment.amount, mode: action.payload.payment.mode, receipt_number: action.payload.payment.receiptNumber, receipt_photo_url: action.payload.payment.receiptPhoto, notes: action.payload.payment.notes });
        await applyClientPaymentToAccount(action.payload.clientId, action.payload.payment);
        break;
      case 'UPDATE_CLIENT_PAYMENT':
        await db.updateClientTransaction(action.payload.payment.id, { date: action.payload.payment.date, type: action.payload.payment.type, amount: action.payload.payment.amount, mode: action.payload.payment.mode, receipt_number: action.payload.payment.receiptNumber, receipt_photo_url: action.payload.payment.receiptPhoto, notes: action.payload.payment.notes });
        await applyClientPaymentDelta(action.payload.clientId, action.payload.payment.type, (action.payload.payment.amount || 0) - (action.payload.previousAmount || 0));
        break;
      case 'DELETE_CLIENT_PAYMENT': {
        // Le montant se lit sur le SERVEUR avant la suppression : l'état local
        // a déjà retiré la ligne quand cette fonction s'exécute.
        const { data: gone } = await supabase.from('client_transactions').select('type, amount').eq('id', action.payload.paymentId).maybeSingle();
        await db.deleteClientTransaction(action.payload.paymentId);
        if (gone) await applyClientPaymentDelta(action.payload.clientId, gone.type, -(+gone.amount || 0));
        break;
      }
      case 'UPDATE_PRODUCT_STOCK': {
        // maybeSingle() avoids 406 if product was concurrently deleted
        const { data } = await supabase.from('products').select('stock, buy_price, selling_price').eq('id', action.payload.productId).maybeSingle();
        if (data) await supabase.from('products').update({ stock: (+data.stock) + action.payload.quantity, buy_price: action.payload.buyPrice ?? data.buy_price, selling_price: action.payload.sellPrice ?? data.selling_price }).eq('id', action.payload.productId);
        break;
      }
      case 'ADD_DRIVER': await db.addDriver({ id: action.payload.id, name: action.payload.name, status: action.payload.status ?? 'Actif', phone: action.payload.phone ?? null, email: action.payload.email ?? null, address: action.payload.address ?? null }); break;
      case 'DELETE_DRIVER': await db.deleteDriver(action.payload); break;
      case 'LOG_ACTIVITY': await db.addActivityLog({ user_id: action.payload.userId, action: action.payload.action, details: action.payload.details }); break;
      default: break;
    }
}

// ─── Context ──────────────────────────────────────────────────────────────────

const StateContext    = createContext<AppState | undefined>(undefined);
const DispatchContext = createContext<React.Dispatch<AppAction> | undefined>(undefined);

// ─── refetchEntityAfterAction ─────────────────────────────────────────────────
// After a failed write we call this to re-fetch the affected slice from
// Supabase and dispatch HYDRATE so the optimistic change is reverted.
// Also called after successful writes on tables with sub-records (brigades,
// shop sales, etc.) to keep related data consistent.

async function refetchEntityAfterAction(
  action: AppAction,
  dispatch: React.Dispatch<AppAction>
): Promise<void> {
  try {
    switch (action.type) {
      // ── Tanks ───────────────────────────────────────────────────────────
      case 'ADD_TANK': case 'UPDATE_TANK': case 'DELETE_TANK': case 'ADJUST_TANK_LEVELS': {
        const raw = await db.getTanks();
        dispatch({ type: 'HYDRATE', payload: { tanks: (raw as any[]).map(mapTank) } });
        break;
      }
      // ── Pumps ───────────────────────────────────────────────────────────
      case 'ADD_PUMP': case 'UPDATE_PUMP': case 'DELETE_PUMP': {
        const raw = await db.getPumps();
        dispatch({ type: 'HYDRATE', payload: { pumps: (raw as any[]).map(mapPump) } });
        break;
      }
      // ── Tracks ──────────────────────────────────────────────────────────
      case 'ADD_TRACK': case 'UPDATE_TRACK': case 'DELETE_TRACK': {
        const raw = await db.getTracks();
        dispatch({ type: 'HYDRATE', payload: { tracks: (raw as any[]).map(mapTrack) } });
        break;
      }
      // ── Pompistes ───────────────────────────────────────────────────────
      case 'ADD_POMPISTE': case 'UPDATE_POMPISTE': case 'DELETE_POMPISTE':
      case 'UPDATE_WORKER_PERMISSIONS': {
        const pompistes = await loadPompistesEnriched();
        dispatch({ type: 'HYDRATE', payload: { pompistes } });
        break;
      }
      case 'UPDATE_WORKER_ACOMPTE':
      case 'UPDATE_WORKER_ABSENCE':
      case 'ADD_WORKER_PAYMENT':
      case 'DELETE_WORKER_ACOMPTE':
      case 'DELETE_WORKER_ABSENCE':
      case 'DELETE_WORKER_PAYMENT':
      case 'MARK_PAYMENT_PAID': {
        const workerType = (action as any).payload?.workerType;
        if (workerType === 'pompiste') {
          const pompistes = await loadPompistesEnriched();
          dispatch({ type: 'HYDRATE', payload: { pompistes } });
        } else if (workerType === 'chef_brigade') {
          const brigadeChefs = await loadBrigadeChefsEnriched();
          dispatch({ type: 'HYDRATE', payload: { brigadeChefs } });
        } else if (workerType === 'gerant') {
          const gerants = await loadGerantsEnriched();
          dispatch({ type: 'HYDRATE', payload: { gerants } });
        } else if (workerType === 'magasin') {
          const magasinWorkers = await loadMagasinWorkersEnriched();
          dispatch({ type: 'HYDRATE', payload: { magasinWorkers } });
        }
        break;
      }
      // ── Brigade Chefs ────────────────────────────────────────────────────
      case 'ADD_BRIGADE_CHEF': case 'UPDATE_BRIGADE_CHEF': case 'DELETE_BRIGADE_CHEF': {
        const brigadeChefs = await loadBrigadeChefsEnriched();
        dispatch({ type: 'HYDRATE', payload: { brigadeChefs } });
        break;
      }
      // ── Gérants ──────────────────────────────────────────────────────────
      case 'ADD_GERANT': case 'UPDATE_GERANT': case 'DELETE_GERANT': {
        const gerants = await loadGerantsEnriched();
        dispatch({ type: 'HYDRATE', payload: { gerants } });
        break;
      }
      // ── Magasin workers ───────────────────────────────────────────────────
      case 'ADD_MAGASIN_WORKER': case 'UPDATE_MAGASIN_WORKER': case 'DELETE_MAGASIN_WORKER': {
        const magasinWorkers = await loadMagasinWorkersEnriched();
        dispatch({ type: 'HYDRATE', payload: { magasinWorkers } });
        break;
      }
      // ── Suppliers ─────────────────────────────────────────────────────────
      case 'ADD_SUPPLIER': case 'UPDATE_SUPPLIER': case 'DELETE_SUPPLIER':
      case 'ADD_SUPPLIER_PAYMENT': case 'ADD_SUPPLIER_APPOINTMENT': {
        dispatch({ type: 'HYDRATE', payload: { suppliers: await loadSuppliersEnriched() } });
        break;
      }
      // ── Clients ───────────────────────────────────────────────────────────
      case 'ADD_CLIENT': case 'UPDATE_CLIENT': case 'DELETE_CLIENT':
      case 'ADD_CLIENT_PAYMENT': case 'UPDATE_CLIENT_PAYMENT': case 'DELETE_CLIENT_PAYMENT':
      case 'ADD_CLIENT_APPOINTMENT': {
        // Tout l'historique, sans plafond : un règlement d'il y a deux ans reste
        // une ligne du compte du client (`loadClientsEnriched`).
        dispatch({ type: 'HYDRATE', payload: { clients: await loadClientsEnriched() } });
        break;
      }
      // ── Products / Brands ─────────────────────────────────────────────────
      case 'ADD_PRODUCT': case 'UPDATE_PRODUCT': case 'DELETE_PRODUCT': case 'UPDATE_PRODUCT_STOCK': {
        const raw = await db.getProducts();
        dispatch({ type: 'HYDRATE', payload: { products: (raw as any[]).map(mapProduct) } });
        break;
      }
      case 'ADD_BRAND': case 'UPDATE_BRAND': case 'DELETE_BRAND': {
        const raw = await db.getBrands();
        dispatch({ type: 'HYDRATE', payload: { productBrands: (raw as any[]).map(mapBrand) } });
        break;
      }
      // ── Brigades ──────────────────────────────────────────────────────────
      case 'ADD_BRIGADE': case 'UPDATE_BRIGADE': case 'DELETE_BRIGADE': case 'UPDATE_BRIGADE_STATUS': {
        const raw       = await db.getBrigades();
        const assignRaw = await supabase.from('brigade_pompiste_assignments').select('brigade_id, pompiste_id').then(r => { if (r.error) throw r.error; return r.data ?? []; });
        const brigades  = (raw as any[]).map(b => {
          const m = mapBrigade(b);
          m.pompisteIds = rowsWhere(assignRaw as any[], 'brigade_id', b.id).map(a => a.pompiste_id);
          return m;
        });
        // Supprimer une brigade emporte ses lignes de trésorerie côté base
        // (`cleanBrigadeDependencies`) : les soldes doivent se relire dans le
        // même mouvement, sinon les comptes gardent à l'écran l'argent d'une
        // brigade qui n'existe plus.
        if (action.type === 'DELETE_BRIGADE') {
          const treasuryTransactions = ((await db.getTreasuryTransactions()) as any[]).map(mapTreasuryTx);
          const accounts = ((await db.getBankAccounts()) as any[]).map(mapBankAccount);
          dispatch({ type: 'HYDRATE', payload: {
            brigades, treasuryTransactions,
            bankAccounts: accounts.map(b => ({ ...b, balance: bankBalanceOf(b, treasuryTransactions) })),
          } });
          break;
        }
        dispatch({ type: 'HYDRATE', payload: { brigades } });
        break;
      }
      // ── Fuel Sales ────────────────────────────────────────────────────────
      case 'ADD_FUEL_SALE': case 'UPDATE_FUEL_SALE': case 'DELETE_FUEL_SALE': {
        const data = await dbSelectAll<any>('fuel_sales');
        dispatch({ type: 'HYDRATE', payload: { fuelSales: (data as any[]).map(mapFuelSale) } });
        break;
      }
      // ── Shop Sales ────────────────────────────────────────────────────────
      case 'ADD_SHOP_SALE': case 'UPDATE_SHOP_SALE': case 'DELETE_SHOP_SALE': {
        dispatch({ type: 'HYDRATE', payload: { shopSales: await loadShopSalesEnriched() } });
        break;
      }
      // ── Delivery Notes ────────────────────────────────────────────────────
      case 'ADD_DELIVERY_NOTE': case 'UPDATE_DELIVERY_NOTE': case 'DELETE_DELIVERY_NOTE': {
        const raw          = await db.getDeliveryNotes();
        const photosData   = await supabase.from('delivery_note_photos').select('*').then(r => { if (r.error) throw r.error; return r.data ?? []; });
        const paymentsData = await supabase.from('delivery_note_payments').select('*').then(r => { if (r.error) throw r.error; return r.data ?? []; });
        const itemsData    = await supabase.from('delivery_note_items').select('*').then(r => { if (r.error) throw r.error; return r.data ?? []; });
        const deliveryNotes = (raw as any[]).map(d => {
          const m = mapDeliveryNote(d);
          m.photos   = rowsWhere(photosData as any[], 'delivery_note_id', d.id).map(p => p.photo_url);
          m.items    = rowsWhere(itemsData as any[], 'delivery_note_id', d.id).map(mapDeliveryNoteItem);
          m.payments = rowsWhere(paymentsData as any[], 'delivery_note_id', d.id).map(p => ({ id: p.id, date: p.date, amount: +p.amount, mode: p.mode, receiptNumber: p.receipt_number, receiptPhoto: p.receipt_photo_url }));
          return m;
        });
        dispatch({ type: 'HYDRATE', payload: { deliveryNotes } });
        break;
      }
      // ── Fuel Invoices ─────────────────────────────────────────────────────
      case 'ADD_FUEL_INVOICE': case 'UPDATE_FUEL_INVOICE': case 'DELETE_FUEL_INVOICE': {
        const raw    = await supabase.from('fuel_invoices').select('*').order('created_at', { ascending: false }).limit(500).then(r => { if (r.error) throw r.error; return r.data ?? []; });
        const blsRaw = await supabase.from('fuel_invoice_bls').select('*').then(r => { if (r.error) throw r.error; return r.data ?? []; });
        const fuelInvoices = (raw as any[]).map(r => {
          const m = mapFuelInvoice(r);
          m.deliveryNoteIds = rowsWhere(blsRaw as any[], 'invoice_id', r.id).map(b => b.delivery_note_id);
          return m;
        });
        dispatch({ type: 'HYDRATE', payload: { fuelInvoices } });
        break;
      }
      // ── Fuel Receipts ─────────────────────────────────────────────────────
      case 'ADD_FUEL_RECEIPT': case 'UPDATE_FUEL_RECEIPT': case 'DELETE_FUEL_RECEIPT': {
        const raw     = await supabase.from('fuel_receipts').select('*').order('created_at', { ascending: false }).limit(500).then(r => { if (r.error) throw r.error; return r.data ?? []; });
        const invsRaw = await supabase.from('fuel_receipt_invoices').select('*').then(r => { if (r.error) throw r.error; return r.data ?? []; });
        const fuelReceipts = (raw as any[]).map(r => {
          const m = mapFuelReceipt(r);
          m.invoiceIds = rowsWhere(invsRaw as any[], 'receipt_id', r.id).map(b => b.invoice_id);
          return m;
        });
        dispatch({ type: 'HYDRATE', payload: { fuelReceipts } });
        break;
      }
      // ── Purchases ─────────────────────────────────────────────────────────
      case 'ADD_PURCHASE': case 'UPDATE_PURCHASE': case 'DELETE_PURCHASE': {
        const { data: purchasesData } = await supabase.from('purchases').select('*').order('created_at', { ascending: false }).limit(500);
        const { data: itemsData }    = await supabase.from('purchase_items').select('*');
        const { data: paymentsData } = await supabase.from('purchase_payments').select('*');
        if (purchasesData) {
          const purchases = buildPurchases(
            purchasesData as any[], (itemsData ?? []) as any[], (paymentsData ?? []) as any[]);
          dispatch({ type: 'HYDRATE', payload: { purchases } });
        }
        break;
      }
      // ── Expenses ──────────────────────────────────────────────────────────
      // ── Treasury ──────────────────────────────────────────────────────────
      case 'ADD_BANK_ACCOUNT': case 'UPDATE_BANK_ACCOUNT': case 'DELETE_BANK_ACCOUNT':
      case 'ADD_TREASURY_TX': case 'UPDATE_TREASURY_TX': case 'DELETE_TREASURY_TX': {
        const treasuryTransactions = ((await db.getTreasuryTransactions()) as any[]).map(mapTreasuryTx);
        const accounts = ((await db.getBankAccounts()) as any[]).map(mapBankAccount);
        dispatch({
          type: 'HYDRATE',
          payload: {
            treasuryTransactions,
            bankAccounts: accounts.map(b => ({ ...b, balance: bankBalanceOf(b, treasuryTransactions) })),
          },
        });
        break;
      }
      case 'ADD_EXPENSE': case 'UPDATE_EXPENSE': case 'DELETE_EXPENSE': {
        const raw = await db.getExpenses();
        dispatch({ type: 'HYDRATE', payload: { expenses: (raw as any[]).map(mapExpense) } });
        break;
      }
      // ── Inventories ───────────────────────────────────────────────────────
      case 'ADD_INVENTORY': case 'UPDATE_INVENTORY': case 'DELETE_INVENTORY': case 'SAVE_INVENTORY': {
        const raw = await db.getInventories();
        dispatch({ type: 'HYDRATE', payload: { inventories: (raw as any[]).map(mapInventory) } });
        break;
      }
      // ── Daily Reports ─────────────────────────────────────────────────────
      case 'ADD_DAILY_REPORT': {
        const raw = await db.getDailyReports();
        dispatch({ type: 'HYDRATE', payload: { dailyReports: (raw as any[]).map(mapDailyReport) } });
        break;
      }
      // ── Settings ──────────────────────────────────────────────────────────
      case 'SET_SETTINGS': {
        const raw = await db.getSettings();
        if (raw) dispatch({ type: 'HYDRATE', payload: { settings: mapSettings(raw) } });
        break;
      }
      default: break;
    }
  } catch (refetchErr) {
    console.error('[refetchEntityAfterAction] Refetch failed after error:', refetchErr);
  }
}

// ─── AppProvider ──────────────────────────────────────────────────────────────

interface AppProviderProps {
  children: ReactNode;
  /**
   * Remounts the store when the signed-in user changes (see App.tsx). React
   * strips `key` before props reach the component, so it is declared only
   * because this project has no @types/react to supply JSX.IntrinsicAttributes.
   */
  key?: string;
}

export const AppProvider = ({ children }: AppProviderProps) => {
  const [state, dispatch] = useReducer(appReducer, initialState);

  // Id of the user the store has been hydrated for. Doubles as the
  // double-invocation guard (StrictMode / Concurrent Mode) the old
  // `hydrationStarted` ref provided, while still allowing a genuine re-hydration
  // when a different user signs in.
  const hydratedForUser = useRef<string | null>(null);
  // Prevents concurrent re-hydrations (e.g. TOKEN_REFRESHED fires while initial
  // hydrate is still in progress).
  const isHydrating = useRef(false);

  // ── Auth session gate ──────────────────────────────────────────────────────
  // AppProvider also wraps the login screen (it supplies the station name and
  // logo), so hydration must not fire its ~40 table reads before anyone is
  // signed in: RLS returns nothing to an anonymous visitor anyway, and that
  // burst of requests only slowed the login down — and on a shared IP it helped
  // trip Supabase's rate limiter, which is what produced the 429 on
  // `/auth/v1/token`.
  //
  // It also means a login always hydrates, even when React keeps this provider
  // mounted across the login → app transition (both branches of App render an
  // <AppProvider> at the same position, so the instance is reused and a one-shot
  // guard would have left the store frozen on its logged-out contents).
  //
  // Seeded synchronously from localStorage so hydration starts on the first
  // frame instead of waiting on getSession(); every query still goes through
  // supabase-js, which renews the token and applies RLS before answering.
  // `null` = signed out.
  const [sessionUserId, setSessionUserId] = useState<string | null>(
    () => readPersistedSession()?.user?.id ?? null,
  );

  useEffect(() => {
    let alive = true;
    let authEventSeen = false;

    supabase.auth.getSession()
      .then(({ data }) => { if (alive && !authEventSeen) setSessionUserId(data.session?.user?.id ?? null); })
      .catch(() => { /* keep whatever the stored session said */ });

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      // Same id → React bails out, so token refreshes never re-trigger a hydrate.
      authEventSeen = true;
      if (alive) setSessionUserId(session?.user?.id ?? null);
    });

    return () => { alive = false; subscription.unsubscribe(); };
  }, []);

  const [retryVersion, setRetryVersion] = useState(0);
  /**
   * Relecture des SEULS lots de la phase 2 en échec, posée par l'hydratation
   * quand la phase 1 a abouti. Le bouton « Réessayer » passe par elle : il
   * n'y a aucune raison de tout recharger — et de réafficher l'écran de
   * chargement — parce qu'une table de fond n'a pas répondu.
   */
  const retryFailedUnitsRef = useRef<(() => boolean) | null>(null);
  /** Nouveaux essais automatiques consécutifs après un échec de la phase 1. */
  const phase1AutoRetries = useRef(0);
  useEffect(() => {
    let nextRetry = 0;
    const retry = () => {
      if (isHydrating.current || Date.now() < nextRetry) return;
      nextRetry = Date.now() + 30_000;
      if (retryFailedUnitsRef.current?.()) return;
      hydratedForUser.current = null;
      setRetryVersion(v => v + 1);
    };
    window.addEventListener('station:retry-hydration', retry);
    return () => window.removeEventListener('station:retry-hydration', retry);
  }, []);

  // ── Initial hydration from Supabase (two-phase progressive loading) ────────
  useEffect(() => {
    let cancelled = false;
    let phase1Timeout: ReturnType<typeof setTimeout>;

    // Signed out: the login screen only needs the station branding.
    if (sessionUserId === null) {
      hydratedForUser.current = null;
      (async () => {
        try {
          const raw = await db.getSettings();
          if (!cancelled && raw) {
            dispatch({ type: 'HYDRATE', payload: { settings: mapSettings(raw) } });
          }
        } catch {
          /* branding is cosmetic — the login form works without it */
        } finally {
          if (!cancelled) dispatch({ type: 'SET_LOADING', payload: false });
        }
      })();
      return () => { cancelled = true; };
    }

    if (hydratedForUser.current === sessionUserId) return;
    hydratedForUser.current = sessionUserId;

    // ── Lots de la phase 2 restés en échec : relus seuls, automatiquement ──
    const pendingUnits = new Set<Phase2Unit>();
    const retryTimers: ReturnType<typeof setTimeout>[] = [];
    let unitRetryRunning = false;
    let unitRetryAttempt = 0;

    /**
     * Relit un lot SANS écraser des écritures encore en route — même règle que
     * la relecture temps réel (`freshSlice`) : on attend que la file
     * d'écriture soit vide, et une écriture mise en file pendant la lecture
     * rend la lecture caduque.
     */
    const freshUnit = async (unit: Phase2Unit): Promise<Partial<AppState> | null> => {
      for (let attempt = 0; attempt < 5; attempt++) {
        await whenWritesIdle();
        const generation = writeGeneration;
        const payload = await PHASE2_UNIT_LOADERS[unit]();
        if (cancelled) return null;
        if (pendingWrites === 0 && generation === writeGeneration) return payload;
      }
      return null;
    };

    const scheduleUnitRetry = () => {
      if (cancelled || !pendingUnits.size || unitRetryAttempt >= MAX_UNIT_RETRIES) return;
      const delay = UNIT_RETRY_DELAYS_MS[Math.min(unitRetryAttempt, UNIT_RETRY_DELAYS_MS.length - 1)];
      unitRetryAttempt++;
      retryTimers.push(setTimeout(() => { void runUnitRetry(); }, delay));
    };

    async function runUnitRetry(): Promise<void> {
      if (cancelled || unitRetryRunning || !pendingUnits.size) return;
      unitRetryRunning = true;
      const units = [...pendingUnits];
      try {
        const results = await Promise.allSettled(units.map(freshUnit));
        if (cancelled) return;
        const payload: Partial<AppState> = {};
        const statuses: HydrationStatus = {};
        const at = Date.now();
        results.forEach((outcome, i) => {
          const unit = units[i];
          if (outcome.status === 'fulfilled' && outcome.value) {
            Object.assign(payload, outcome.value);
            pendingUnits.delete(unit);
            for (const name of PHASE2_UNIT_TABLES[unit]) statuses[name] = { state: 'ready', at };
          } else {
            const error = outcome.status === 'rejected'
              ? errorMessage(outcome.reason)
              : 'Écritures en cours — nouvelle lecture sous peu';
            if (outcome.status === 'rejected') console.warn(`[hydrate] Relecture du lot « ${unit} » en échec :`, outcome.reason);
            for (const name of PHASE2_UNIT_TABLES[unit]) statuses[name] = { state: 'error', error, at };
          }
        });
        // L'historique des brigades est complet : la création redevient possible.
        if (!HISTORY_UNITS.some(u => pendingUnits.has(u))) payload.isSyncing = false;
        if (!pendingUnits.size) statuses.__phase2 = { state: 'ready', at };
        dispatch({ type: 'HYDRATE', payload });
        dispatch({ type: 'SET_HYDRATION_STATUS', payload: statuses });
        if (!pendingUnits.size) console.log('[hydrate] Phase 2 complétée par relecture');
      } finally {
        unitRetryRunning = false;
      }
      if (pendingUnits.size) scheduleUnitRetry();
    }

    async function hydrate() {
      dispatch({ type: 'SET_LOADING', payload: true });
      dispatch({ type: 'SET_HYDRATION_STATUS', payload: { __startup: { state: 'loading' }, __phase2: { state: 'loading' } } });

      // Release the shell after five seconds; keep hydration explicitly pending.
      phase1Timeout = setTimeout(() => {
        if (!cancelled) {
          console.error('[hydrate] Phase 1 timeout: releasing loading spinner');
          dispatch({ type: 'SET_LOADING', payload: false });
          // On NE déclare PAS les données complètes : on signale que le démarrage
          // est lent et que le chargement CONTINUE en arrière-plan. L'indicateur
          // par ressource (voir `hydration`) dit ensuite quelles tables ont
          // réellement abouti et lesquelles ont échoué.
          dispatch({ type: 'SET_HYDRATION_STATUS', payload: { __startup: { state: 'slow', at: Date.now() } } });
          dispatch({
            type: 'ADD_TOAST',
            payload: {
              type: 'warning',
              message: 'Connexion lente : l’application s’ouvre, les données continuent d’arriver en arrière-plan. Les écrans signalent ce qui n’est pas encore chargé.',
            },
          });
        }
      }, 5000);

      try {
        // ── PHASE 1: Small/critical tables → unblock the UI ─────────────
        // We load only what is needed for the app shell and navigation to render.
        // Transactional tables (fuel_sales, shop_sales, purchases, …) are deferred
        // to Phase 2 so the first paint is not blocked by large-table scans.
        console.log('[hydrate] Phase 1 – critical tables…');

        // L'historique lourd — toutes les brigades (index, cuves, encaissements
        // de chaque pompiste) et tout le grand livre de trésorerie — bloquait
        // l'écran « Chargement des données » : plusieurs Mo à télécharger sur
        // le réseau d'un téléphone avant d'afficher quoi que ce soit. Il part
        // désormais JUSTE APRÈS les tables légères, sans bloquer l'affichage.
        // UNE requête (bootstrap) au lieu de ces 16 lectures. Absente/en échec
        // → repli sur les 16 lectures d'origine, dans le même ordre.
        const b1 = await fetchBootstrapBundle(1);
        const p1vals: any[] = b1
          ? [
              b1.tanks ?? [], b1.pumps ?? [], b1.pump_nozzles ?? [], b1.tracks ?? [], b1.drivers ?? [],
              b1.products ?? [], b1.product_brands ?? [],
              b1.pompistes ?? [], b1.brigade_chefs ?? [], b1.gerants ?? [], b1.magasin_workers ?? [],
              b1.clients ?? [], b1.suppliers ?? [],
              b1.station_settings ?? null,
              b1.chef_pompiste_assignments ?? [],
              b1.permission_templates ?? [],
            ]
          : await Promise.all([
              db.getTanks(),
              db.getPumps(),
              db.getNozzles(),
              db.getTracks(),
              db.getDrivers(),
              db.getProducts(),
              db.getBrands(),
              db.getPompistes(),
              db.getBrigadeChefs(),
              db.getGerants(),
              db.getMagasinWorkers(),
              db.getClients(),
              db.getSuppliers(),
              db.getSettings(),
              supabase.from('chef_pompiste_assignments').select('chef_id, pompiste_id').then(r => { if (r.error) throw r.error; return r.data ?? []; }),
              db.getPermissionTemplates(),
            ]);
        const [
          tanksRaw, pumpsRaw, nozzlesRaw, tracksRaw, driversRaw,
          productsRaw, brandsRaw,
          pompistesRaw, chefsRaw, gerantsRaw, magasinRaw,
          clientsRaw, suppliersRaw,
          settingsRaw,
          chefAssignmentsRaw,
          permissionTemplatesRaw,
        ] = p1vals;

        if (cancelled) return;

        // Map Phase 1 data
        const tanks   = (tanksRaw  as any[]).map(mapTank);
        const pumps   = (pumpsRaw  as any[]).map(mapPump);
        const pumpNozzles = (nozzlesRaw as any[]).map(mapNozzle);
        const tracks  = (tracksRaw as any[]).map(mapTrack);
        const drivers = (driversRaw as any[]).map(mapDriver);

        const products = (productsRaw as any[]).map(mapProduct);
        const brands   = (brandsRaw   as any[]).map(mapBrand);

        // Workers without payroll sub-records (added in Phase 2)
        const pompistes = (pompistesRaw as any[]).map(mapPompiste);
        const chefAssignByChef = groupBy(chefAssignmentsRaw as any[], a => a.chef_id);
        const brigadeChefs = (chefsRaw as any[]).map(c => {
          const m = mapBrigadeChef(c);
          m.pompisteIds = (chefAssignByChef.get(c.id) || EMPTY).map(a => a.pompiste_id);
          return m;
        });
        const gerants        = (gerantsRaw  as any[]).map(mapGerant);
        const magasinWorkers = (magasinRaw  as any[]).map(mapMagasinWorker);

        // Clients & suppliers without sub-records (added in Phase 2)
        const clients   = (clientsRaw   as any[]).map(mapClient);
        const suppliers = (suppliersRaw as any[]).map(mapSupplier);

        const settings = settingsRaw ? mapSettings(settingsRaw) : emptySettings;
        const permissionTemplates = (permissionTemplatesRaw as any[]).map(mapPermissionTemplate);

        // Release loading spinner; app can render now
        clearTimeout(phase1Timeout);

        if (cancelled) return;

        dispatch({
          type: 'HYDRATE',
          payload: {
            tanks, pumps, pumpNozzles, tracks, drivers, products, productBrands: brands,
            pompistes, brigadeChefs, gerants, magasinWorkers,
            clients, suppliers, settings, permissionTemplates,
            // Transactional tables start empty; filled by Phase 2 momentarily
            fuelSales: [], shopSales: [], deliveryNotes: [], purchases: [],
            expenses: [], inventories: [], dailyReports: [],
            isSyncing: true,
          },
        });

        // Phase 1 a abouti : le squelette et les écrans de référence sont fiables.
        // Si le délai de 15 s avait levé l'alerte « lent », elle se résout ici.
        dispatch({ type: 'SET_HYDRATION_STATUS', payload: { __startup: { state: 'ready', at: Date.now() } } });

        console.log('[hydrate] Phase 1 complete — UI unblocked');

        // ── PHASE 2: Large/transactional tables (background) ─────────────
        // Each fetch is wrapped in safeQ so a single failing table does not
        // abort the rest.  We also cap row counts on the biggest tables.
        if (cancelled) return;

        console.log('[hydrate] Phase 2 – transactional tables…');

        // `safeQ` empêche toujours qu'une table en échec fasse tomber les autres,
        // mais une lecture ÉCHOUÉE n'est plus présentée comme une liste vide
        // réussie : son statut passe à `error`, visible à l'écran et dans le
        // diagnostic. Elle rend quand même `[]` pour que le reste s'affiche — le
        // statut dit que ce vide est une ERREUR, pas « rien à afficher ».
        const safeQ = async <T,>(name: string, fn: () => Promise<T>): Promise<T> => {
          if (!cancelled) dispatch({ type: 'SET_HYDRATION_STATUS', payload: { [name]: { state: 'loading', at: Date.now() } } });
          try {
            const r = await fn();
            if (!cancelled) dispatch({ type: 'SET_HYDRATION_STATUS', payload: { [name]: { state: 'ready', at: Date.now() } } });
            return r;
          } catch (err) {
            console.error(`[hydrate] Phase 2 – ${name} failed:`, err);
            if (!cancelled) {
              dispatch({
                type: 'SET_HYDRATION_STATUS',
                // `errorMessage`, pas `String(err)` : une erreur supabase-js est
                // un OBJET, qui s'affichait « [object Object] ».
                payload: { [name]: { state: 'error', error: errorMessage(err), at: Date.now() } },
              });
            }
            throw err;
          }
        };

        // ── Démarrage en UNE requête (voir fetchBootstrapBundle) ──────────
        // Une seule requête ramène toutes les tables transactionnelles au lieu
        // de ~32 allers-retours. Absente/en échec → `q` retombe sur `safeQ`,
        // table par table, avec le statut par ressource intact.
        const b2 = await fetchBootstrapBundle(2);
        // Sert depuis le bundle quand la CLÉ y est, sinon fait la lecture
        // d'origine. Le test porte sur la clé, PAS sur le bundle : une tranche
        // en échec omet ses clés, et ces tables-là doivent être relues table
        // par table — jamais servies comme une liste vide « réussie ». Le
        // statut est posé ici pour les clés réellement servies, au lieu de
        // marquer les 32 ressources prêtes d'un bloc dès que le bundle existe.
        const q = <T,>(name: string, key: string, fn: () => Promise<T>): Promise<T> => {
          if (b2 && Array.isArray(b2[key])) {
            if (!cancelled) dispatch({ type: 'SET_HYDRATION_STATUS', payload: { [name]: { state: 'ready', at: Date.now() } } });
            return Promise.resolve(b2[key] as unknown as T);
          }
          return safeQ(name, fn);
        };

        // ── Chaque lecture est RÉGLÉE : une table en échec ne fait plus tout tomber ──
        // Avant, un seul `Promise.all` : la première table en échec (délai
        // dépassé, disjoncteur de lecture ouvert) faisait rejeter le lot
        // entier, RIEN de la phase 2 n'était appliqué, et l'écran annonçait
        // « Erreur de chargement : Erreur inconnue. Rechargez la page. »
        // Chaque lecture rend désormais sa donnée ou `LOAD_FAILED` ; un lot
        // n'est appliqué que si TOUTES ses tables sont là — jamais de liste
        // vide « réussie » — et les lots en échec sont relus seuls,
        // automatiquement (voir `runUnitRetry`).
        const settle = <T,>(p: Promise<T>): Promise<T | typeof LOAD_FAILED> =>
          p.catch(() => LOAD_FAILED as typeof LOAD_FAILED);
        const failedUnits = new Set<Phase2Unit>();
        /** Le lot si toutes ses lectures ont abouti ; sinon `null`, et il sera relu. */
        const takeUnit = (unit: Phase2Unit, raws: unknown[], build: () => Partial<AppState>): Partial<AppState> | null => {
          if (raws.some(r => r === LOAD_FAILED)) { failedUnits.add(unit); return null; }
          try {
            return build();
          } catch (err) {
            // Une ligne illisible ne doit pas emporter le reste du démarrage.
            console.error(`[hydrate] Phase 2 – lot « ${unit} » illisible :`, err);
            failedUnits.add(unit);
            const at = Date.now();
            dispatch({
              type: 'SET_HYDRATION_STATUS',
              payload: Object.fromEntries(PHASE2_UNIT_TABLES[unit].map(n => [n, { state: 'error' as const, error: errorMessage(err), at }])),
            });
            return null;
          }
        };

        // L'historique des brigades et la trésorerie arrivent en premier : ce
        // sont eux que le tableau de bord et les caisses affichent d'abord.
        const historyP = Promise.all([
          settle(q('Brigades', 'brigades', () => db.getBrigades())),
          settle(q('Brigade Assignments', 'brigade_pompiste_assignments', async () => {
            const { data, error } = await supabase.from('brigade_pompiste_assignments').select('brigade_id, pompiste_id');
            if (error) throw error; return data ?? [];
          })),
          settle(q('Bank Accounts', 'bank_accounts', () => db.getBankAccounts())),
          settle(q('Treasury', 'treasury_transactions', () => db.getTreasuryTransactions())),
        ]).then(([brigadesRaw, brigadeAssignmentsRaw, bankAccountsRaw, treasuryRaw]) => {
          if (cancelled) return;
          const brigadesPart = takeUnit('brigades', [brigadesRaw, brigadeAssignmentsRaw], () => {
            const assignByBrigade = groupBy(brigadeAssignmentsRaw as any[], a => a.brigade_id);
            return {
              brigades: (brigadesRaw as any[]).map(b => {
                const m = mapBrigade(b);
                m.pompisteIds = (assignByBrigade.get(b.id) || EMPTY).map(a => a.pompiste_id);
                return m;
              }),
            };
          });
          const treasuryPart = takeUnit('treasury', [bankAccountsRaw, treasuryRaw], () => {
            const treasuryTransactions = (treasuryRaw as any[]).map(mapTreasuryTx);
            // Bank balances are derived from the ledger so a card can never drift
            // from its own history.
            const bankAccounts = (bankAccountsRaw as any[])
              .map(mapBankAccount)
              .map(b => ({ ...b, balance: bankBalanceOf(b, treasuryTransactions) }));
            return { treasuryTransactions, bankAccounts };
          });
          const payload = { ...brigadesPart, ...treasuryPart };
          if (Object.keys(payload).length) dispatch({ type: 'HYDRATE', payload });
        });

        void historyP.catch(() => {}); // observed now; awaited below before applying data

        const [
          decalageHistoryRaw, tpeRaw, alertsRaw, brigadeAccountings,
          fuelSalesRaw, shopSalesRaw, deliveryNotesRaw, purchasesRaw,
          expensesRaw, inventoriesRaw, dailyReportsRaw,
          acomptesRaw, absencesRaw, paymentRecordsRaw,
          dnPaymentsRaw, dnPhotosRaw,
          purchaseItemsRaw, purchasePaymentsRaw,
          shopItemsRaw,
          supplierApptRaw, supplierDebtRaw,
          clientApptRaw, clientTxRaw,
          dnItemsRaw,
          fuelInvoicesRaw, fuelInvoiceBlsRaw, fuelReceiptsRaw, fuelReceiptInvoicesRaw,
        ] = await Promise.all(([
          // Ces quatre lectures attendaient chacune la précédente, APRÈS tout le
          // reste : elles partent maintenant avec les autres.
          q('Décalage History', 'pompiste_decalage_history', async () => {
            const { data, error } = await supabase.from('pompiste_decalage_history').select('*');
            if (error) throw error; return data ?? [];
          }),
          q('TPE Transactions', 'tpe_transactions', async () => {
            const { data, error } = await supabase.from('tpe_transactions').select('*').order('date', { ascending: false });
            if (error) throw error; return data ?? [];
          }),
          q('Brigade Décalage Alerts', 'brigade_decalage_alerts', async () => {
            const { data, error } = await supabase.from('brigade_decalage_alerts').select('*').order('created_at', { ascending: false }).limit(200);
            if (error) throw error; return data ?? [];
          }),
          // Brigade accountings (+ justifications) — required by the Fiche Journalière
          // (espèces reçues, TPE/Tags, décalages par pompiste) and the dashboards.
          // Depuis le bundle : jointure locale des deux tables brutes (même
          // résultat que `loadBrigadeAccountingsWithJustifications`).
          // Les DEUX tables doivent être présentes. Les comptabilités et leurs
          // justifications voyagent dans deux tranches distinctes : avec une
          // seule des deux, la jointure rendrait des comptabilités SANS leurs
          // justifications — un résultat qui ressemble à une lecture réussie
          // alors qu'il manque les espèces reçues, TPE/Tags et décalages. Dans
          // ce cas on repasse par le chargeur atomique, qui lit les deux.
          (b2 && Array.isArray(b2.brigade_accounting) && Array.isArray(b2.brigade_accounting_justifications))
            ? (() => {
              if (!cancelled) dispatch({ type: 'SET_HYDRATION_STATUS', payload: { 'Brigade Accountings': { state: 'ready', at: Date.now() } } });
              return Promise.resolve(mergeBrigadeAccountings(b2.brigade_accounting, b2.brigade_accounting_justifications));
            })()
            : safeQ('Brigade Accountings', loadBrigadeAccountingsWithJustifications),
          // Large tables — capped at 500 most-recent rows
          q('Fuel Sales', 'fuel_sales', async () => {
            return dbSelectAll<any>('fuel_sales');
          }),
          q('Shop Sales', 'shop_sales', async () => {
            return dbSelectAll<any>('shop_sales');
          }),
          q('Delivery Notes', 'delivery_notes', () => db.getDeliveryNotes()),
          q('Purchases', 'purchases', async () => {
            const { data, error } = await supabase.from('purchases').select('*').order('created_at', { ascending: false }).limit(500);
            if (error) throw error; return data ?? [];
          }),
          q('Expenses', 'expenses', () => db.getExpenses()),
          q('Inventories', 'inventories', () => db.getInventories()),
          q('Daily Reports', 'daily_reports', () => db.getDailyReports()),
          // Payroll sub-records (all workers combined)
          q('Worker Acomptes', 'worker_acomptes', async () => {
            const { data, error } = await supabase.from('worker_acomptes').select('*');
            if (error) throw error; return data ?? [];
          }),
          q('Worker Absences', 'worker_absences', async () => {
            const { data, error } = await supabase.from('worker_absences').select('*');
            if (error) throw error; return data ?? [];
          }),
          q('Payment Records', 'worker_payment_records', async () => {
            const { data, error } = await supabase.from('worker_payment_records').select('*');
            if (error) throw error; return data ?? [];
          }),
          // Sub-records for delivery notes / purchases / shop sales
          q('DN Payments', 'delivery_note_payments', async () => {
            const { data, error } = await supabase.from('delivery_note_payments').select('*');
            if (error) throw error; return data ?? [];
          }),
          q('DN Photos', 'delivery_note_photos', async () => {
            const { data, error } = await supabase.from('delivery_note_photos').select('*');
            if (error) throw error; return data ?? [];
          }),
          q('Purchase Items', 'purchase_items', async () => {
            const { data, error } = await supabase.from('purchase_items').select('*');
            if (error) throw error; return data ?? [];
          }),
          q('Purchase Payments', 'purchase_payments', async () => {
            const { data, error } = await supabase.from('purchase_payments').select('*');
            if (error) throw error; return data ?? [];
          }),
          q('Shop Sale Items', 'shop_sale_items', () => dbSelectAll<any>('shop_sale_items', { orderBy: 'sale_id', ascending: true })),
          // Client / Supplier sub-records
          q('Supplier Appointments', 'supplier_appointments', async () => {
            const { data, error } = await supabase.from('supplier_appointments').select('*');
            if (error) throw error; return data ?? [];
          }),
          q('Supplier Debt Payments', 'supplier_debt_payments', async () => {
            const { data, error } = await supabase.from('supplier_debt_payments').select('*');
            if (error) throw error; return data ?? [];
          }),
          q('Client Appointments', 'client_appointments', () => dbSelectAll<any>('client_appointments')),
          q('Client Transactions', 'client_transactions', () => dbSelectAll<any>('client_transactions')),
          q('Delivery Note Items', 'delivery_note_items', async () => {
            const { data, error } = await supabase.from('delivery_note_items').select('*');
            if (error) throw error; return data ?? [];
          }),
          q('Fuel Invoices', 'fuel_invoices', async () => {
            const { data, error } = await supabase.from('fuel_invoices').select('*').order('created_at', { ascending: false }).limit(500);
            if (error) throw error; return data ?? [];
          }),
          q('Fuel Invoice BLs', 'fuel_invoice_bls', async () => {
            const { data, error } = await supabase.from('fuel_invoice_bls').select('*');
            if (error) throw error; return data ?? [];
          }),
          q('Fuel Receipts', 'fuel_receipts', async () => {
            const { data, error } = await supabase.from('fuel_receipts').select('*').order('created_at', { ascending: false }).limit(500);
            if (error) throw error; return data ?? [];
          }),
          q('Fuel Receipt Invoices', 'fuel_receipt_invoices', async () => {
            const { data, error } = await supabase.from('fuel_receipt_invoices').select('*');
            if (error) throw error; return data ?? [];
          }),
        ] as Promise<any>[]).map(p => settle(p)));


        if (cancelled) return;

        // ── Map Phase 2 data — lot par lot ────────────────────────────────
        // Un index par clé pour chaque fusion parent/enfant — voir `groupBy`.
        const of = (m: Map<unknown, any[]>, k: unknown) => m.get(k) || EMPTY;
        const phase2Payload: Partial<AppState> = Object.assign({},
          takeUnit('fuelSales', [fuelSalesRaw], () => ({ fuelSales: (fuelSalesRaw as any[]).map(mapFuelSale) })),

          takeUnit('shopSales', [shopSalesRaw, shopItemsRaw], () => {
            const shopItemsBySale = groupBy(shopItemsRaw as any[], i => i.sale_id);
            return {
              shopSales: (shopSalesRaw as any[]).map(s => {
                const m = mapShopSale(s);
                m.items = of(shopItemsBySale, s.id).map(i => ({ productId: i.product_id, productName: i.product_name, quantity: +i.quantity, price: +i.price, tva: +(i.tva ?? 0) }));
                return m;
              }),
            };
          }),

          takeUnit('deliveryNotes', [deliveryNotesRaw, dnPhotosRaw, dnItemsRaw, dnPaymentsRaw], () => {
            const dnPhotosByNote   = groupBy(dnPhotosRaw as any[], p => p.delivery_note_id);
            const dnItemsByNote    = groupBy(dnItemsRaw as any[], i => i.delivery_note_id);
            const dnPaymentsByNote = groupBy(dnPaymentsRaw as any[], p => p.delivery_note_id);
            return {
              deliveryNotes: (deliveryNotesRaw as any[]).map(d => {
                const m = mapDeliveryNote(d);
                m.photos   = of(dnPhotosByNote, d.id).map(p => p.photo_url);
                m.items    = of(dnItemsByNote, d.id).map(mapDeliveryNoteItem);
                m.payments = of(dnPaymentsByNote, d.id).map(p => ({ id: p.id, date: p.date, amount: +p.amount, mode: p.mode, receiptNumber: p.receipt_number, receiptPhoto: p.receipt_photo_url }));
                return m;
              }),
            };
          }),

          takeUnit('fuelInvoices', [fuelInvoicesRaw, fuelInvoiceBlsRaw], () => {
            const blsByInvoice = groupBy(fuelInvoiceBlsRaw as any[], b => b.invoice_id);
            return {
              fuelInvoices: (fuelInvoicesRaw as any[]).map(r => {
                const m = mapFuelInvoice(r);
                m.deliveryNoteIds = of(blsByInvoice, r.id).map(b => b.delivery_note_id);
                return m;
              }),
            };
          }),

          takeUnit('fuelReceipts', [fuelReceiptsRaw, fuelReceiptInvoicesRaw], () => {
            const invoicesByReceipt = groupBy(fuelReceiptInvoicesRaw as any[], b => b.receipt_id);
            return {
              fuelReceipts: (fuelReceiptsRaw as any[]).map(r => {
                const m = mapFuelReceipt(r);
                m.invoiceIds = of(invoicesByReceipt, r.id).map(b => b.invoice_id);
                return m;
              }),
            };
          }),

          takeUnit('purchases', [purchasesRaw, purchaseItemsRaw, purchasePaymentsRaw], () => ({
            purchases: buildPurchases(purchasesRaw as any[], purchaseItemsRaw as any[], purchasePaymentsRaw as any[]),
          })),
          takeUnit('expenses', [expensesRaw], () => ({ expenses: (expensesRaw as any[]).map(mapExpense) })),
          takeUnit('inventories', [inventoriesRaw], () => ({ inventories: (inventoriesRaw as any[]).map(mapInventory) })),
          takeUnit('dailyReports', [dailyReportsRaw], () => ({ dailyReports: (dailyReportsRaw as any[]).map(mapDailyReport) })),

          // Paie : acomptes, absences, salaires et décalages de chaque employé.
          takeUnit('payroll', [acomptesRaw, absencesRaw, paymentRecordsRaw, decalageHistoryRaw], () => {
            const workerKey = (r: any) => `${r.worker_type}|${r.worker_id}`;
            const acomptesByWorker   = groupBy(acomptesRaw as any[], workerKey);
            const absencesByWorker   = groupBy(absencesRaw as any[], workerKey);
            const paymentsByWorker   = groupBy(paymentRecordsRaw as any[], workerKey);
            const decalageByPompiste = groupBy(decalageHistoryRaw as any[], d => d.pompiste_id);
            const chefAssignByChef2  = groupBy(chefAssignmentsRaw as any[], a => a.chef_id);

            const pompistes = (pompistesRaw as any[]).map(p => {
              const m = mapPompiste(p);
              m.acomptes      = of(acomptesByWorker, 'pompiste|' + p.id).map(mapAcompte);
              m.absences      = of(absencesByWorker, 'pompiste|' + p.id).map(mapAbsence);
              m.paymentRecord = of(paymentsByWorker, 'pompiste|' + p.id).map(mapPaymentRecord);
              m.decalageHistory = of(decalageByPompiste, p.id)
                .map(d => ({
                  brigadeId: d.brigade_id,
                  date: d.date,
                  amount: +d.amount,
                  type: d.type as 'BONUS' | 'RETENUE',
                }));
              return m;
            });

            const brigadeChefs = (chefsRaw as any[]).map(c => {
              const m = mapBrigadeChef(c);
              m.pompisteIds   = of(chefAssignByChef2, c.id).map(a => a.pompiste_id);
              m.acomptes      = of(acomptesByWorker, 'chef_brigade|' + c.id).map(mapAcompte);
              m.absences      = of(absencesByWorker, 'chef_brigade|' + c.id).map(mapAbsence);
              m.paymentRecord = of(paymentsByWorker, 'chef_brigade|' + c.id).map(mapPaymentRecord);
              return m;
            });

            const gerants = (gerantsRaw as any[]).map(g => {
              const m = mapGerant(g);
              m.acomptes      = of(acomptesByWorker, 'gerant|' + g.id).map(mapAcompte);
              m.absences      = of(absencesByWorker, 'gerant|' + g.id).map(mapAbsence);
              m.paymentRecord = of(paymentsByWorker, 'gerant|' + g.id).map(mapPaymentRecord);
              return m;
            });

            const magasinWorkers = (magasinRaw as any[]).map(m2 => {
              const m = mapMagasinWorker(m2);
              m.acomptes      = of(acomptesByWorker, 'magasin|' + m2.id).map(mapAcompte);
              m.absences      = of(absencesByWorker, 'magasin|' + m2.id).map(mapAbsence);
              m.paymentRecord = of(paymentsByWorker, 'magasin|' + m2.id).map(mapPaymentRecord);
              return m;
            });

            return { pompistes, brigadeChefs, gerants, magasinWorkers };
          }),

          // Fournisseurs : échéances et règlements.
          takeUnit('suppliers', [supplierApptRaw, supplierDebtRaw], () => {
            const supplierApptBy = groupBy(supplierApptRaw as any[], a => a.supplier_id);
            const supplierDebtBy = groupBy(supplierDebtRaw as any[], p => p.supplier_id);
            return {
              suppliers: (suppliersRaw as any[]).map(s => {
                const m = mapSupplier(s);
                m.appointments = of(supplierApptBy, s.id).map(a => ({ id: a.id, purchaseId: a.purchase_id, date: a.date, amount: +a.amount, notes: a.notes, isPaid: a.is_paid }));
                m.debtPayments = of(supplierDebtBy, s.id).map(p => ({ id: p.id, purchaseId: p.purchase_id, deliveryNoteId: p.delivery_note_id, date: p.date, amount: +p.amount, totalDue: +p.total_due, rest: +p.rest, paymentMode: p.payment_mode, chequeNumber: p.cheque_number, notes: p.notes }));
                return m;
              }),
            };
          }),

          // Clients : échéances et mouvements.
          takeUnit('clients', [clientApptRaw, clientTxRaw], () => {
            const clientApptBy = groupBy(clientApptRaw as any[], a => a.client_id);
            const clientTxBy   = groupBy(clientTxRaw as any[], t => t.client_id);
            return {
              clients: (clientsRaw as any[]).map(c => {
                const m = mapClient(c);
                m.appointments      = of(clientApptBy, c.id).map(a => ({ id: a.id, saleId: a.sale_id, date: a.date, amount: +a.amount, notes: a.notes, isPaid: a.is_paid }));
                m.transactionHistory = of(clientTxBy, c.id).map(t => ({ id: t.id, date: t.date, type: t.type, amount: +t.amount, mode: t.mode, receiptNumber: t.receipt_number, receiptPhoto: t.receipt_photo_url, notes: t.notes }));
                return m;
              }),
            };
          }),

          takeUnit('tpe', [tpeRaw], () => ({ tpeTransactions: (tpeRaw as any[]).map(mapTpeTransaction) })),
          takeUnit('decalageAlerts', [alertsRaw], () => ({ brigadeDecalageAlerts: (alertsRaw as any[]).map(mapBrigadeDecalageAlert) })),
          takeUnit('brigadeAccountings', [brigadeAccountings], () => ({ brigadeAccountings: brigadeAccountings as BrigadeAccounting[] })),
        );

        // L'historique (brigades, trésorerie) doit être en place avant de
        // déclarer le chargement terminé.
        await historyP;
        if (cancelled) return;

        // Tant que l'historique des brigades manque, leur création reste
        // bloquée (`isSyncing`) : ouvrir une brigade sans connaître la
        // précédente fausserait ses index de départ. Avant, l'échec du
        // démarrage remettait ce verrou à `false`.
        const historyReady = !HISTORY_UNITS.some(u => failedUnits.has(u));
        dispatch({ type: 'HYDRATE', payload: { ...phase2Payload, isSyncing: !historyReady } });
        phase1AutoRetries.current = 0;

        if (!failedUnits.size) {
          dispatch({ type: 'SET_HYDRATION_STATUS', payload: { __phase2: { state: 'ready' } } });
          console.log('[hydrate] Phase 2 complete — all data loaded');
        } else {
          // Rien de bloquant : l'application tourne, la bannière nomme ce qui
          // manque, et ces lots-là sont relus seuls — sans écran de chargement
          // ni « Rechargez la page ».
          console.warn(`[hydrate] Phase 2 partielle — relecture programmée : ${[...failedUnits].join(', ')}`);
          failedUnits.forEach(u => pendingUnits.add(u));
          retryFailedUnitsRef.current = () => {
            if (cancelled || !pendingUnits.size) return false;
            void runUnitRetry();
            return true;
          };
          scheduleUnitRetry();
        }

      } catch (err) {
        clearTimeout(phase1Timeout);
        if (cancelled) return;
        // Le VRAI message — une erreur supabase-js est un objet, pas une
        // `Error` : elle s'affichait « Erreur inconnue ».
        const message = errorMessage(err);
        console.error('[hydrate] Critical error in Phase 1:', err);
        dispatch({ type: 'SET_LOADING', payload: false });
        dispatch({
          type: 'SET_HYDRATION_STATUS',
          payload: { __phase2: { state: 'error', error: message }, __startup: { state: 'error', error: message, at: Date.now() } },
        });
        // Une coupure passagère se répare seule : nouvel essai automatique
        // (trois au plus d'affilée), le bouton « Réessayer » restant
        // disponible entre-temps.
        const autoRetry = phase1AutoRetries.current < PHASE1_AUTO_RETRY_DELAYS_MS.length;
        dispatch({
          type: 'ADD_TOAST',
          payload: {
            type: 'error',
            message: autoRetry
              ? `Erreur de chargement : ${message}. Nouvel essai automatique dans quelques secondes.`
              : `Erreur de chargement : ${message}. Cliquez sur « Réessayer » ou rechargez la page.`,
          },
        });
        if (autoRetry) {
          const delay = PHASE1_AUTO_RETRY_DELAYS_MS[phase1AutoRetries.current++];
          retryTimers.push(setTimeout(() => {
            if (cancelled || isHydrating.current) return;
            hydratedForUser.current = null;
            setRetryVersion(v => v + 1);
          }, delay));
        }
      }
    }

    isHydrating.current = true;
    hydrate().finally(() => { isHydrating.current = false; });
    return () => {
      cancelled = true;
      hydratedForUser.current = null;
      clearTimeout(phase1Timeout);
      retryTimers.forEach(clearTimeout);
      retryFailedUnitsRef.current = null;
    };
  }, [dispatch, sessionUserId, retryVersion]);

  // ── Realtime subscriptions ────────────────────────────────────────────────
  // Wire up the existing subscribeTable() helper so DB changes DZDe by other
  // sessions (or directly in the Supabase dashboard) reflect in the app live.
  useEffect(() => {
    // Nothing to watch until someone is signed in — RLS would reject the joins
    // anyway, and opening the socket from the login screen only adds noise.
    if (!sessionUserId) return;

    // Map each table to a lightweight re-fetch that returns the new state slice
    let stopped = false;
    type SliceFn = () => Promise<Partial<AppState>>;
    const tableMap: Record<string, SliceFn> = {
      tanks:   async () => ({ tanks:           ((await db.getTanks())        as any[]).map(mapTank) }),
      pumps:   async () => ({ pumps:           ((await db.getPumps())        as any[]).map(mapPump) }),
      pump_nozzles: async () => ({ pumpNozzles: ((await db.getNozzles())    as any[]).map(mapNozzle) }),
      tracks:  async () => ({ tracks:          ((await db.getTracks())       as any[]).map(mapTrack) }),
      products: async () => ({ products:       ((await db.getProducts())     as any[]).map(mapProduct) }),
      product_brands: async () => ({ productBrands: ((await db.getBrands()) as any[]).map(mapBrand) }),
      pompistes: async () => ({ pompistes:     await loadPompistesEnriched() }),
      brigade_chefs: async () => ({ brigadeChefs: await loadBrigadeChefsEnriched() }),
      gerants: async () => ({ gerants:         await loadGerantsEnriched() }),
      magasin_workers: async () => ({ magasinWorkers: await loadMagasinWorkersEnriched() }),
      // Rebuild WITH sub-records — voir `loadClientsEnriched`. Mapper la seule
      // ligne du client vidait son historique de règlements à chaque événement.
      suppliers: async () => ({ suppliers:     await loadSuppliersEnriched() }),
      clients:  async () => ({ clients:        await loadClientsEnriched() }),
      expenses: async () => ({ expenses:       ((await db.getExpenses())     as any[]).map(mapExpense) }),
      treasury_transactions: async () => {
        const treasuryTransactions = ((await db.getTreasuryTransactions()) as any[]).map(mapTreasuryTx);
        const raw = ((await db.getBankAccounts()) as any[]).map(mapBankAccount);
        return {
          treasuryTransactions,
          bankAccounts: raw.map(b => ({ ...b, balance: bankBalanceOf(b, treasuryTransactions) })),
        };
      },
      bank_accounts: async () => {
        const treasuryTransactions = ((await db.getTreasuryTransactions()) as any[]).map(mapTreasuryTx);
        const raw = ((await db.getBankAccounts()) as any[]).map(mapBankAccount);
        return {
          treasuryTransactions,
          bankAccounts: raw.map(b => ({ ...b, balance: bankBalanceOf(b, treasuryTransactions) })),
        };
      },
      brigades: async () => {
        const raw       = await db.getBrigades();
        const assignRaw = await supabase.from('brigade_pompiste_assignments').select('brigade_id, pompiste_id').then(r => { if (r.error) throw r.error; return r.data ?? []; });
        const brigadeAccountings = await loadBrigadeAccountingsWithJustifications();
        return { brigades: (raw as any[]).map(b => { const m = mapBrigade(b); m.pompisteIds = rowsWhere(assignRaw as any[], 'brigade_id', b.id).map(a => a.pompiste_id); return m; }), brigadeAccountings };
      },
      fuel_sales: async () => {
        const data = await dbSelectAll<any>('fuel_sales');
        return { fuelSales: (data as any[]).map(mapFuelSale) };
      },
      // Idem : sans ses articles, une vente magasin ne dit plus ce qui a été pris.
      shop_sales: async () => ({ shopSales: await loadShopSalesEnriched() }),
      // Rebuild WITH sub-records — a lossy refetch here would drop `items`,
      // and later edits/deletes would then roll back only the first cuve.
      delivery_notes: loadDeliveryNotesEnriched,
      // Rebuild WITH sub-records — exactly like `delivery_notes` above. Mapping
      // the header alone dropped `items` and `payments` from EVERY achat as soon
      // as any realtime event fired, and a later edit or delete then rolled back
      // nothing at all on the cuves (the rollback reads `items`).
      // Every write path touches the `purchases` row itself, so this one
      // subscription is enough to cover item/payment changes too.
      purchases: loadPurchasesEnriched,
    };

    const unsubs: (() => void)[] = [];

    /**
     * Relit une table SANS écraser des écritures encore en route.
     *
     * On attend que la file d'écriture soit vide avant de lire, et si une
     * écriture a été mise en file pendant la lecture, la lecture est dépassée :
     * on recommence. Sinon l'état optimiste (une comptabilité de brigade et
     * ses bons tout juste saisis) était remplacé par une base incomplète.
     */
    const freshSlice = async (sliceFn: SliceFn): Promise<Partial<AppState> | null> => {
      for (let attempt = 0; attempt < 5; attempt++) {
        await whenWritesIdle();
        const generation = writeGeneration;
        const payload = await sliceFn();
        if (!stopped && pendingWrites === 0 && generation === writeGeneration) return payload;
      }
      return null; // l'écran écrit sans cesse : la prochaine relecture fera foi
    };

    // Plusieurs événements d'une même table pendant une relecture n'en
    // relancent qu'UNE de plus, au lieu d'une par événement.
    const inFlight: Record<string, boolean> = {};
    const rerun: Record<string, boolean> = {};
    const refreshTable = async (table: string, sliceFn: SliceFn) => {
      if (inFlight[table]) { rerun[table] = true; return; }
      inFlight[table] = true;
      try {
        do {
          rerun[table] = false;
          const payload = await freshSlice(sliceFn);
          if (payload) dispatch({ type: 'HYDRATE', payload });
        } while (rerun[table]);
      } catch (err) {
        console.error(`[realtime] Refetch failed for ${table}:`, err);
      } finally {
        inFlight[table] = false;
      }
    };

    // Un enregistrement envoie une RAFALE d'événements sur la même table (vingt
    // pistolets, dix lignes de trésorerie…). On attend que la rafale se calme
    // avant de relire : une seule relecture au lieu d'une par ligne écrite.
    const debounce: Record<string, ReturnType<typeof setTimeout>> = {};
    const REALTIME_DEBOUNCE_MS = 600;
    for (const [table, sliceFn] of Object.entries(tableMap)) {
      unsubs.push(subscribeTable(table, () => {
        clearTimeout(debounce[table]);
        debounce[table] = setTimeout(() => { void refreshTable(table, sliceFn); }, REALTIME_DEBOUNCE_MS);
      }));
    }
    unsubs.push(() => Object.values(debounce).forEach(clearTimeout));

    // ── Fallback when the websocket cannot be reached ────────────────────────
    // Some machines sit behind a resolver or firewall that blocks `wss://`
    // (net::ERR_NAME_NOT_RESOLVED, repeated for every reconnect attempt). Live
    // push is then impossible, but the app must not quietly serve stale data:
    // poll the volatile tables instead, and only while the tab is on screen.
    const POLLED_TABLES = [
      'tanks', 'products', 'fuel_sales', 'shop_sales', 'purchases',
      'expenses', 'treasury_transactions', 'brigades', 'clients',
    ];
    // Les tables PHYSIQUES qui composent chaque entrée polled — tables filles
    // comprises. Un changement sur une seule d'entre elles doit relire l'entité :
    // sinon un nouveau règlement client (dans `client_transactions`) passerait
    // inaperçu parce que la ligne `clients` n'a pas bougé.
    const POLL_INTERVAL_MS = 60_000;
    const POLL_MIN_GAP_MS  = 20_000;
    const WARN_AFTER_MS    = 30_000;

    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let warnTimer: ReturnType<typeof setTimeout> | null = null;
    let lastPollAt = 0;
    let pollInFlight = false;
    let pollCursor = 0;
    let warnedOffline = false;

    const refreshPolledTables = async () => {
      if (stopped || isHydrating.current || pollInFlight || document.visibilityState !== 'visible') return;
      pollInFlight = true;
      lastPollAt = Date.now();
      try {
        // One complete entity per tick, including children. No full-table hash.
        for (const table of [POLLED_TABLES[pollCursor++ % POLLED_TABLES.length]]) {
          const sliceFn = tableMap[table];
          if (!sliceFn) continue;
          try {
            const payload = await freshSlice(sliceFn);
            if (payload) {
              dispatch({ type: 'HYDRATE', payload });

            }
          } catch (err) {
            console.warn(`[poll] Refresh failed for ${table}:`, err);
          }
        }
      } finally {
        pollInFlight = false;
      }
    };

    // Returning to the tab is when stale data is most obvious — refresh then too.
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastPollAt > POLL_MIN_GAP_MS) {
        refreshPolledTables();
      }
    };

    const startPolling = () => {
      if (pollTimer) return;
      pollTimer = setInterval(refreshPolledTables, POLL_INTERVAL_MS);
      document.addEventListener('visibilitychange', onVisibilityChange);
      refreshPolledTables();
    };

    const stopPolling = () => {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };

    const unwatchHealth = onRealtimeHealthChange((health: RealtimeHealth) => {
      if (health === 'offline') {
        startPolling();
        // Warn only if it stays down: a brief blip reconnects on its own and
        // does not deserve a message blaming the machine's network.
        if (!warnedOffline && !warnTimer) {
          warnTimer = setTimeout(() => {
            warnedOffline = true;
            warnTimer = null;
            dispatch({
              type: 'ADD_TOAST',
              payload: {
                type: 'warning',
                message:
                  'Mise à jour en direct indisponible sur ce poste. ' +
                  'Les données sont actualisées progressivement en arrière-plan.',
              },
            });
          }, WARN_AFTER_MS);
        }
      } else if (health === 'online') {
        if (warnTimer) { clearTimeout(warnTimer); warnTimer = null; }
        stopPolling();
      }
    });

    return () => {
      stopped = true;
      unsubs.forEach(u => u());
      unwatchHealth();
      stopPolling();
      if (warnTimer) clearTimeout(warnTimer);
    };
  }, [dispatch, sessionUserId]);

  // NOTE: We deliberately do NOT re-hydrate on the Supabase 'TOKEN_REFRESHED'
  // event. That event fires whenever the JWT is silently renewed — including
  // every time the user switches back to this tab after it was in the
  // background — and re-fetching all critical tables there made the whole UI
  // appear to "auto-refresh" itself each time the app regained focus. Data
  // should only be reloaded on an explicit user action (e.g. a page reload),
  // not implicitly from a token renewal.

  // ── Synced dispatch: optimistic update + Supabase write ───────────────────
  //
  // On write failure: show an error toast AND re-fetch the affected entity
  // from the DB to revert the optimistic change, so the UI reflects reality.
  const syncedDispatch = useCallback((action: AppAction): void => {
    dispatch(action); // optimistic update first — UI stays snappy

    enqueueSync(action).then(async () => {
      // Le niveau des cuves est le seul chiffre que le SERVEUR calcule et non le
      // client : `adjust_tank_level` fait `current = current + delta` sur la
      // ligne verrouillée. L'optimisme local part, lui, de l'état du navigateur —
      // périmé dès qu'un autre poste a livré ou clôturé une brigade entre-temps,
      // et borné différemment (la RPC plafonne à 0). On relit donc les cuves
      // juste après l'écriture : l'écran Cuves affiche alors ce que la base
      // contient VRAIMENT, sans attendre un rechargement de l'application.
      if (action.type === 'ADJUST_TANK_LEVELS') {
        await refetchEntityAfterAction(action, dispatch);
      }
    }).catch(async (err: unknown) => {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error('[syncedDispatch] DB write failed:', (action as any).type, errMsg);

      // Notify the user with an actionable error toast
      dispatch({
        type: 'ADD_TOAST',
        payload: {
          type: 'error',
          message: `Erreur de sauvegarde (${(action as any).type}): ${errMsg}`,
        },
      });

      // Revert the optimistic change by re-fetching from the database
      await refetchEntityAfterAction(action, dispatch);
    });
  }, [dispatch]);

  return (
    <StateContext.Provider value={state}>
      <DispatchContext.Provider value={syncedDispatch}>
        {children}
      </DispatchContext.Provider>
    </StateContext.Provider>
  );
};

// ─── Context hooks ─────────────────────────────────────────────────────────────

export const useAppState = () => {
  const ctx = useContext(StateContext);
  if (!ctx) throw new Error('useAppState must be used within AppProvider');
  return ctx;
};

export const useAppDispatch = () => {
  const ctx = useContext(DispatchContext);
  if (!ctx) throw new Error('useAppDispatch must be used within AppProvider');
  return ctx;
};

// Réexport des types/outils de statut (définis dans lib/hydrationSummary, pure
// et testable hors React) pour que les consommateurs existants continuent de les
// importer depuis le store.
export {
  hydrationLabel, summarizeHydration,
  type HydrationStatus, type HydrationSummary, type HydrationIssue,
  type ResourceStatus, type ResourceLoadState,
};

/**
 * Résumé actionnable de l'état de chargement, pour les bannières et badges.
 * Remplace le message générique par la liste exacte de ce qui n'a pas abouti.
 */
export function useHydrationSummary(): HydrationSummary {
  const { hydration } = useAppState();
  return useMemo(() => summarizeHydration(hydration), [hydration]);
}

export const useRtl = () => {
  const { isRtl } = useAppState();
  const dispatch  = useAppDispatch();
  return { isRtl, toggleRtl: () => dispatch({ type: 'TOGGLE_RTL' }) };
};

// ─── useModulePermission: per-module action gating ───────────────────────────
const ALL_ALLOWED: UserPermission = {
  voir: true, creer: true, modifier: true, supprimer: true,
  imprimer: true, exporter: true, scanner: true, generer: true,
};
const NONE_ALLOWED: UserPermission = {
  voir: false, creer: false, modifier: false, supprimer: false,
  imprimer: false, exporter: false, scanner: false, generer: false,
};

/**
 * Returns the current user's permission flags for a module.
 * Admins always get full access. Workers get exactly what the admin granted
 * (missing module → everything false). Use this to show/hide action buttons:
 *
 *   const perm = useModulePermission('Cuves');
 *   {perm.creer && <button>Ajouter</button>}
 */
export function useModulePermission(moduleId: string): UserPermission {
  const { currentUserRole, currentUserPermissions } = useAppState();
  return useMemo(() => {
    if (currentUserRole === 'admin') return ALL_ALLOWED;
    return currentUserPermissions?.[moduleId] ?? NONE_ALLOWED;
  }, [currentUserRole, currentUserPermissions, moduleId]);
}

// ─── useBizPermission: per-interface gating inside a business part ────────────
export interface BizPermission {
  voir: boolean; creer: boolean; modifier: boolean; supprimer: boolean;
}
const BIZ_ALL: BizPermission  = { voir: true,  creer: true,  modifier: true,  supprimer: true };
const BIZ_NONE: BizPermission = { voir: false, creer: false, modifier: false, supprimer: false };

/**
 * Permission flags of the connected user for one interface of a business part
 * (Restaurant / Cafétéria / Lavage / Magasin).
 *
 *   const perm = useBizPermission('restaurant', 'stock');
 *   {perm.creer && <button>Nouveau produit</button>}
 *
 * Admins (and the fuel-station roles, which never reach these pages) get full
 * access; a part employee gets exactly what the admin ticked in the employee's
 * Permissions modal — and only inside their own part.
 */
export function useBizPermission(moduleKey: string, interfaceId: string): BizPermission {
  const { currentUserRole, currentModuleWorker } = useAppState();
  return useMemo(() => {
    if (currentUserRole !== 'module_worker') return BIZ_ALL;
    if (!currentModuleWorker || currentModuleWorker.moduleKey !== moduleKey) return BIZ_NONE;
    const p = currentModuleWorker.permissions || {};
    const can = (a: string) => !!p[`${interfaceId}.${a}`];
    // Actions are meaningless without "voir" — the page is not reachable anyway.
    if (!can('voir')) return BIZ_NONE;
    return { voir: true, creer: can('creer'), modifier: can('modifier'), supprimer: can('supprimer') };
  }, [currentUserRole, currentModuleWorker, moduleKey, interfaceId]);
}

// ─── useSupabaseDispatch: alias for useAppDispatch (already synced) ───────────
/**
 * @deprecated Use useAppDispatch() — it already syncs to Supabase.
 * Kept for backward compatibility only.
 */
export function useSupabaseDispatch() {
  const dispatch = useAppDispatch();

  return useCallback(async (action: AppAction) => {
    // Always update local state first (optimistic)
    dispatch(action);

    // Persist to Supabase in background
    try {
      switch (action.type) {
        // ── Tanks ──────────────────────────────────────────────────────────
        case 'ADD_TANK':
          await db.addTank({ id: action.payload.id, name: action.payload.name, type: action.payload.type, capacity: action.payload.capacity, current: action.payload.current, degrees: action.payload.degrees, alert_threshold: action.payload.alertThreshold, notes: action.payload.notes, is_favorite: !!action.payload.isFavorite });
          break;
        case 'UPDATE_TANK':
          await db.updateTank(action.payload.id, { name: action.payload.name, type: action.payload.type, capacity: action.payload.capacity, current: action.payload.current, degrees: action.payload.degrees, alert_threshold: action.payload.alertThreshold, notes: action.payload.notes, is_favorite: !!action.payload.isFavorite });
          break;
        case 'DELETE_TANK':
          await db.deleteTank(action.payload);
          break;

        // ── Tracks ─────────────────────────────────────────────────────────
        case 'ADD_TRACK':
          await db.addTrack({ id: action.payload.id, name: action.payload.name });
          break;
        case 'UPDATE_TRACK':
          await db.updateTrack(action.payload.id, { name: action.payload.name, updated_at: new Date().toISOString() });
          break;
        case 'DELETE_TRACK':
          await db.deleteTrack(action.payload);
          break;

        // ── Pumps ──────────────────────────────────────────────────────────
        case 'ADD_PUMP':
          await db.addPump({ id: action.payload.id, number: action.payload.number, name: action.payload.name, tank_id: nz(action.payload.tankId), track_id: nz(action.payload.trackId), type: action.payload.type, last_index: action.payload.lastIndex, status: action.payload.status });
          break;
        case 'UPDATE_PUMP':
          await db.updatePump(action.payload.id, { number: action.payload.number, name: action.payload.name, tank_id: nz(action.payload.tankId), track_id: nz(action.payload.trackId), type: action.payload.type, last_index: action.payload.lastIndex, status: action.payload.status, current_brigade_start_index: action.payload.currentBrigadeStartIndex });
          break;
        case 'DELETE_PUMP':
          await db.deletePump(action.payload);
          break;

        // ── Suppliers ──────────────────────────────────────────────────────
        case 'ADD_SUPPLIER':
          await db.addSupplier({ id: action.payload.id, ref: action.payload.ref, name: action.payload.name, contact: action.payload.contact, phone: action.payload.phone, email: action.payload.email, address: action.payload.address, balance: action.payload.balance, total_purchases: action.payload.totalPurchases, nif: action.payload.nif, nis: action.payload.nis, article: action.payload.article, rc: action.payload.rc, type: action.payload.type });
          break;
        case 'UPDATE_SUPPLIER':
          await db.updateSupplier(action.payload.id, { ref: action.payload.ref, name: action.payload.name, contact: action.payload.contact, phone: action.payload.phone, email: action.payload.email, address: action.payload.address, balance: action.payload.balance, total_purchases: action.payload.totalPurchases, nif: action.payload.nif, nis: action.payload.nis, article: action.payload.article, rc: action.payload.rc, type: action.payload.type });
          break;
        case 'DELETE_SUPPLIER':
          await db.deleteSupplier(action.payload);
          break;

        // ── Clients ────────────────────────────────────────────────────────
        case 'ADD_CLIENT':
          await db.addClient({ id: action.payload.id, name: action.payload.name, phone: action.payload.phone, cin: action.payload.cin, email: action.payload.email, address: action.payload.address, contact_person: action.payload.contactPerson, balance: action.payload.balance, debt: action.payload.debt, credit_limit: action.payload.creditLimit, payment_delay: action.payload.paymentDelay, type: action.payload.type, payment_mode: action.payload.paymentMode, nif: action.payload.nif, nis: action.payload.nis, article: action.payload.article, rc: action.payload.rc, advance_balance: action.payload.advanceBalance ?? 0, opening_debt: action.payload.openingDebt ?? 0, opening_advance: action.payload.openingAdvance ?? 0, opening_date: nz(action.payload.openingDate), opening_notes: nz(action.payload.openingNotes) });
          break;
        case 'UPDATE_CLIENT':
          await db.updateClient(action.payload.id, { name: action.payload.name, phone: action.payload.phone, cin: action.payload.cin, email: action.payload.email, address: action.payload.address, contact_person: action.payload.contactPerson, balance: action.payload.balance, debt: action.payload.debt, credit_limit: action.payload.creditLimit, payment_delay: action.payload.paymentDelay, type: action.payload.type, payment_mode: action.payload.paymentMode, nif: action.payload.nif, nis: action.payload.nis, article: action.payload.article, rc: action.payload.rc, advance_balance: action.payload.advanceBalance ?? 0, opening_debt: action.payload.openingDebt ?? 0, opening_advance: action.payload.openingAdvance ?? 0, opening_date: nz(action.payload.openingDate), opening_notes: nz(action.payload.openingNotes) });
          break;
        case 'DELETE_CLIENT':
          await db.deleteClient(action.payload);
          break;

        // ── Products ───────────────────────────────────────────────────────
        case 'ADD_PRODUCT':
          await db.addProduct({ id: action.payload.id, ref: action.payload.ref, name: action.payload.name, category: action.payload.category, buy_price: action.payload.buyPrice, selling_price: action.payload.sellingPrice, stock: action.payload.stock, min_stock: action.payload.minStock, barcode: action.payload.barcode, image_url: action.payload.imageUrl || action.payload.image, unit: action.payload.unit, brand: action.payload.brand, brand_id: nz(action.payload.brandId), tva_rate: action.payload.tvaRate ?? 0 });
          break;
        case 'UPDATE_PRODUCT':
          await db.updateProduct(action.payload.id, { ref: action.payload.ref, name: action.payload.name, category: action.payload.category, buy_price: action.payload.buyPrice, selling_price: action.payload.sellingPrice, stock: action.payload.stock, min_stock: action.payload.minStock, barcode: action.payload.barcode, image_url: action.payload.imageUrl || action.payload.image, unit: action.payload.unit, brand: action.payload.brand, brand_id: nz(action.payload.brandId), tva_rate: action.payload.tvaRate ?? 0 });
          break;
        case 'DELETE_PRODUCT':
          await db.deleteProduct(action.payload);
          break;

        // ── Product Brands ─────────────────────────────────────────────────
        case 'ADD_BRAND':
          await db.addBrand({ id: action.payload.id, name: action.payload.name });
          break;
        case 'UPDATE_BRAND':
          await db.updateBrand(action.payload.id, { name: action.payload.name });
          break;
        case 'DELETE_BRAND':
          await db.deleteBrand(action.payload);
          break;

        // ── Pompistes ──────────────────────────────────────────────────────
        case 'ADD_POMPISTE':
          await db.addPompiste({ id: action.payload.id, name: action.payload.name, phone: action.payload.phone, email: action.payload.email, cin: action.payload.cin, address: action.payload.address, photo_url: action.payload.photoUrl, status: action.payload.status, track_id: nz(action.payload.trackId), chef_id: nz(action.payload.chefId), base_salary: action.payload.baseSalary, salary_type: nz((action.payload as any).salaryType), work_days: (action.payload as any).workDays ?? null, cnas_date: nz((action.payload as any).cnasDate), has_access: action.payload.hasAccess, username: action.payload.username, permissions: action.payload.permissions || {}, hire_date: nz(action.payload.hireDate) });
          break;
        case 'UPDATE_POMPISTE':
          await db.updatePompiste(action.payload.id, { name: action.payload.name, phone: action.payload.phone, email: action.payload.email, cin: action.payload.cin, address: action.payload.address, photo_url: action.payload.photoUrl, status: action.payload.status, track_id: nz(action.payload.trackId), chef_id: nz(action.payload.chefId), base_salary: action.payload.baseSalary, salary_type: nz((action.payload as any).salaryType), work_days: (action.payload as any).workDays ?? null, cnas_date: nz((action.payload as any).cnasDate), has_access: action.payload.hasAccess, username: action.payload.username, permissions: action.payload.permissions || {}, hire_date: nz(action.payload.hireDate) });
          break;
        case 'DELETE_POMPISTE':
          await db.deletePompiste(action.payload);
          break;

        // ── Brigade Chefs ──────────────────────────────────────────────────
        case 'ADD_BRIGADE_CHEF':
          await db.addBrigadeChef({ id: action.payload.id, name: action.payload.name, phone: action.payload.phone, email: action.payload.email, cin: action.payload.cin, address: action.payload.address, photo_url: action.payload.photoUrl, status: action.payload.status, base_salary: action.payload.baseSalary, salary_type: nz((action.payload as any).salaryType), work_days: (action.payload as any).workDays ?? null, cnas_date: nz((action.payload as any).cnasDate), has_access: action.payload.hasAccess, username: action.payload.username, permissions: action.payload.permissions || {}, hire_date: nz(action.payload.hireDate) });
          if (action.payload.pompisteIds?.length) await supabase.from('chef_pompiste_assignments').insert(action.payload.pompisteIds.map(pid => ({ chef_id: action.payload.id, pompiste_id: pid })));
          break;
        case 'UPDATE_BRIGADE_CHEF':
          await db.updateBrigadeChef(action.payload.id, { name: action.payload.name, phone: action.payload.phone, email: action.payload.email, cin: action.payload.cin, address: action.payload.address, photo_url: action.payload.photoUrl, status: action.payload.status, base_salary: action.payload.baseSalary, salary_type: nz((action.payload as any).salaryType), work_days: (action.payload as any).workDays ?? null, cnas_date: nz((action.payload as any).cnasDate), has_access: action.payload.hasAccess, username: action.payload.username, permissions: action.payload.permissions || {}, hire_date: nz(action.payload.hireDate) });
          if (action.payload.pompisteIds !== undefined) { await supabase.from('chef_pompiste_assignments').delete().eq('chef_id', action.payload.id); if (action.payload.pompisteIds.length) await supabase.from('chef_pompiste_assignments').insert(action.payload.pompisteIds.map(pid => ({ chef_id: action.payload.id, pompiste_id: pid }))); }
          break;
        case 'DELETE_BRIGADE_CHEF':
          await db.deleteBrigadeChef(action.payload);
          break;

        // ── Gérants ────────────────────────────────────────────────────────
        case 'ADD_GERANT':
          await db.addGerant({ id: action.payload.id, name: action.payload.name, phone: action.payload.phone, email: action.payload.email, cin: action.payload.cin, address: action.payload.address, photo_url: action.payload.photoUrl, status: action.payload.status, base_salary: action.payload.baseSalary, salary_type: nz((action.payload as any).salaryType), work_days: (action.payload as any).workDays ?? null, cnas_date: nz((action.payload as any).cnasDate), has_access: action.payload.hasAccess, username: action.payload.username, permissions: action.payload.permissions || {}, hire_date: nz(action.payload.hireDate) });
          break;
        case 'UPDATE_GERANT':
          await db.updateGerant(action.payload.id, { name: action.payload.name, phone: action.payload.phone, email: action.payload.email, cin: action.payload.cin, address: action.payload.address, photo_url: action.payload.photoUrl, status: action.payload.status, base_salary: action.payload.baseSalary, salary_type: nz((action.payload as any).salaryType), work_days: (action.payload as any).workDays ?? null, cnas_date: nz((action.payload as any).cnasDate), has_access: action.payload.hasAccess, username: action.payload.username, permissions: action.payload.permissions || {}, hire_date: nz(action.payload.hireDate) });
          break;
        case 'DELETE_GERANT':
          await db.deleteGerant(action.payload);
          break;

        // ── Magasin Workers ────────────────────────────────────────────────
        case 'ADD_MAGASIN_WORKER':
          await db.addMagasinWorker({ id: action.payload.id, name: action.payload.name, phone: action.payload.phone, email: action.payload.email, cin: action.payload.cin, address: action.payload.address, photo_url: action.payload.photoUrl, status: action.payload.status, base_salary: action.payload.baseSalary, salary_type: nz((action.payload as any).salaryType), work_days: (action.payload as any).workDays ?? null, cnas_date: nz((action.payload as any).cnasDate), has_access: action.payload.hasAccess, username: action.payload.username, permissions: action.payload.permissions || {}, hire_date: nz(action.payload.hireDate) });
          break;
        case 'UPDATE_MAGASIN_WORKER':
          await db.updateMagasinWorker(action.payload.id, { name: action.payload.name, phone: action.payload.phone, email: action.payload.email, cin: action.payload.cin, address: action.payload.address, photo_url: action.payload.photoUrl, status: action.payload.status, base_salary: action.payload.baseSalary, salary_type: nz((action.payload as any).salaryType), work_days: (action.payload as any).workDays ?? null, cnas_date: nz((action.payload as any).cnasDate), has_access: action.payload.hasAccess, username: action.payload.username, permissions: action.payload.permissions || {}, hire_date: nz(action.payload.hireDate) });
          break;
        case 'DELETE_MAGASIN_WORKER':
          await db.deleteMagasinWorker(action.payload);
          break;

        // ── Brigades ───────────────────────────────────────────────────────
        case 'ADD_BRIGADE': {
          const b = action.payload;
          await db.addBrigade({ id: b.id, date: b.date, shift: b.shift, chef_id: nz(b.chefId), status: b.status, start_timestamp: b.startTimestamp, end_timestamp: b.endTimestamp, start_time: b.startTime, end_time: b.endTime, start_datetime: nz(b.startDatetime), end_datetime: nz(b.endDatetime), is_active: b.isActive, notes: b.notes, start_indices: b.startIndices || {}, end_indices: b.endIndices || {}, start_tank_levels: b.startTankLevels || {}, end_tank_levels: b.endTankLevels || {}, pompiste_data: b.pompisteData || {} });
          // Insert pompiste assignments
          if (b.pompisteIds?.length) {
            await supabase.from('brigade_pompiste_assignments').insert(b.pompisteIds.map(pid => ({ brigade_id: b.id, pompiste_id: pid })));
          }
          break;
        }
        case 'UPDATE_BRIGADE': {
          const b = action.payload;
          await db.updateBrigade(b.id, { date: b.date, shift: b.shift, chef_id: nz(b.chefId), status: b.status, start_timestamp: b.startTimestamp, end_timestamp: b.endTimestamp, start_time: b.startTime, end_time: b.endTime, start_datetime: nz(b.startDatetime), end_datetime: nz(b.endDatetime), is_active: b.isActive, notes: b.notes, printed_at: b.printedAt, start_indices: b.startIndices || {}, end_indices: b.endIndices || {}, start_tank_levels: b.startTankLevels || {}, end_tank_levels: b.endTankLevels || {}, pompiste_data: b.pompisteData || {} });
          // Sync pompiste assignments
          if (b.pompisteIds) {
            await supabase.from('brigade_pompiste_assignments').delete().eq('brigade_id', b.id);
            if (b.pompisteIds.length) {
              await supabase.from('brigade_pompiste_assignments').insert(b.pompisteIds.map(pid => ({ brigade_id: b.id, pompiste_id: pid })));
            }
          }
          break;
        }
        case 'DELETE_BRIGADE':
          await cleanBrigadeDependencies(action.payload);
          await db.deleteBrigade(action.payload);
          break;
        case 'UPDATE_BRIGADE_STATUS':
          await db.updateBrigade(action.payload.brigadeId, { is_active: action.payload.isActive, status: action.payload.status });
          break;

        // ── Fuel Sales ─────────────────────────────────────────────────────
        case 'ADD_FUEL_SALE':
          await db.addFuelSale({ id: action.payload.id, date: action.payload.date, pump_id: action.payload.pumpId, liters: action.payload.liters, price_per_liter: action.payload.pricePerLiter, total: action.payload.total, payment_mode: action.payload.paymentMode, client_id: nz(action.payload.clientId), bon_number: action.payload.bonNumber, bon_photo_url: action.payload.bonPhotoUrl || action.payload.bonPhoto, pompiste_id: nz(action.payload.pompisteId), brigade_id: nz(action.payload.brigadeId) });
          break;
        case 'UPDATE_FUEL_SALE':
          await db.updateFuelSale(action.payload.id, { pump_id: action.payload.pumpId, liters: action.payload.liters, price_per_liter: action.payload.pricePerLiter, total: action.payload.total, payment_mode: action.payload.paymentMode, client_id: nz(action.payload.clientId), bon_number: action.payload.bonNumber, bon_photo_url: action.payload.bonPhotoUrl });
          break;
        case 'DELETE_FUEL_SALE':
          await db.deleteFuelSale(action.payload);
          break;

        // ── Shop Sales ─────────────────────────────────────────────────────
        case 'ADD_SHOP_SALE': {
          const s = action.payload;
          await db.addShopSale({ id: s.id, date: s.date, client_id: nz(s.clientId), seller_id: nz(s.sellerId), subtotal: s.subtotal, tva_amount: s.tvaAmount ?? 0, total: s.total, payment_mode: s.paymentMode, cheque_number: s.chequeNumber, bon_number: s.bonNumber, bon_photo_url: s.bonPhotoUrl, amount_paid: s.amountPaid ?? 0, rest: s.rest ?? 0, status: s.status, notes: s.notes });
          if (s.items?.length) {
            await db.addShopSaleItems(s.items.map(i => ({ sale_id: s.id, product_id: i.productId, product_name: i.productName, quantity: i.quantity, price: i.price, tva: i.tva ?? 0 })));
          }
          break;
        }
        case 'UPDATE_SHOP_SALE':
          await db.updateShopSale(action.payload.id, { subtotal: action.payload.subtotal, tva_amount: action.payload.tvaAmount, total: action.payload.total, payment_mode: action.payload.paymentMode, amount_paid: action.payload.amountPaid, rest: action.payload.rest, status: action.payload.status, notes: action.payload.notes, printed_at: action.payload.printedAt });
          break;
        case 'DELETE_SHOP_SALE':
          await db.deleteShopSale(action.payload);
          break;

        // ── Delivery Notes ─────────────────────────────────────────────────
        case 'ADD_DELIVERY_NOTE': {
          const d = action.payload;
          await db.addDeliveryNote({ id: d.id, date: d.date, supplier_id: nz(d.supplierId), tank_id: nz(d.tankId), liters: d.liters, price_per_liter: d.pricePerLiter, status: d.status, total: d.total, expiry_date: nz(d.expiryDate) });
          if (d.photos?.length) {
            for (const url of d.photos) {
              await db.addDeliveryNotePhoto({ delivery_note_id: d.id, photo_url: url });
            }
          }
          if (d.payments?.length) {
            for (const p of d.payments) {
              await db.addDeliveryNotePayment({ id: p.id, delivery_note_id: d.id, date: p.date, amount: p.amount, mode: p.mode, receipt_number: p.receiptNumber, receipt_photo_url: p.receiptPhoto });
            }
          }
          break;
        }
        case 'UPDATE_DELIVERY_NOTE':
          await db.updateDeliveryNote(action.payload.id, { date: action.payload.date, supplier_id: nz(action.payload.supplierId), tank_id: nz(action.payload.tankId), liters: action.payload.liters, price_per_liter: action.payload.pricePerLiter, status: action.payload.status, total: action.payload.total, expiry_date: nz(action.payload.expiryDate) });
          break;
        case 'DELETE_DELIVERY_NOTE':
          await db.deleteDeliveryNote(action.payload);
          break;

        // ── Purchases ──────────────────────────────────────────────────────
        case 'ADD_PURCHASE': {
          const p = action.payload;
          await db.addPurchase({ id: p.id, date: p.date, supplier_id: nz(p.supplierId), invoice_number: p.invoiceNumber, due_date: nz(p.dueDate), driver_id: nz(p.driverId), total: p.total, amount_paid: p.amountPaid, rest: p.rest, status: p.status, payment_mode: p.paymentMode, cheque_number: p.chequeNumber, linked_delivery_note_id: nz(p.linkedDeliveryNoteId), notes: p.notes, type: p.type, tva_rate: p.tvaRate ?? 0, tva_active: p.tvaActive ?? false, tank_id: nz(p.tankId), receipt_photo_url: p.receiptPhoto, bl_number: nz(p.blNumber), discount_type: nz(p.discountType), discount_value: p.discountValue ?? 0, discount_amount: p.discountAmount ?? 0, subtotal: p.subtotal ?? 0, tva_amount: p.tvaAmount ?? 0, appointment_active: p.appointmentActive ?? false, appointment_date: nz(p.appointmentDate), appointment_amount: p.appointmentAmount ?? null, appointment_notes: nz(p.appointmentNotes), appointment_paid: p.appointmentPaid ?? false, appointment_paid_at: nz(p.appointmentPaidAt) });
          if (p.items?.length) {
            await db.addPurchaseItems(p.items.map(i => ({ purchase_id: p.id, product_id: nz(i.productId), product_name: i.productName, quantity: i.quantity, buy_price: i.buyPrice, selling_price: i.sellingPrice, min_stock: i.minStock, unit: i.unit, total: i.total, tank_id: nz(i.tankId), tva_active: i.tvaActive ?? false, tva_rate: i.tvaRate ?? 0 })));
          }
          if (p.payments?.length) {
            for (const pay of p.payments) {
              await db.addPurchasePayment({ id: pay.id, purchase_id: p.id, date: pay.date, amount: pay.amount, mode: pay.mode, cheque_number: pay.chequeNumber, bordereau_number: nz(pay.bordereauNumber), account_id: nz(pay.accountId), notes: pay.notes });
            }
          }
          break;
        }
        case 'UPDATE_PURCHASE':
          {
            const p = action.payload;
            await db.updatePurchase(p.id, { date: p.date, supplier_id: nz(p.supplierId), invoice_number: p.invoiceNumber, total: p.total, amount_paid: p.amountPaid, rest: p.rest, status: p.status, payment_mode: p.paymentMode, cheque_number: p.chequeNumber, notes: p.notes, receipt_photo_url: p.receiptPhoto, bl_number: nz(p.blNumber), discount_type: nz(p.discountType), discount_value: p.discountValue ?? 0, discount_amount: p.discountAmount ?? 0, subtotal: p.subtotal ?? 0, tva_amount: p.tvaAmount ?? 0, tva_active: p.tvaActive ?? false, tva_rate: p.tvaRate ?? 0, appointment_active: p.appointmentActive ?? false, appointment_date: nz(p.appointmentDate), appointment_amount: p.appointmentAmount ?? null, appointment_notes: nz(p.appointmentNotes), appointment_paid: p.appointmentPaid ?? false, appointment_paid_at: nz(p.appointmentPaidAt) });
            // Lines and payment methods are rewritten wholesale: without this an
            // edit kept the ORIGINAL rows in Supabase, so any payment method or
            // cuve line added while editing disappeared on the next reload.
            await db.deletePurchaseItems(p.id);
            if (p.items?.length) await db.addPurchaseItems(p.items.map(i => ({ purchase_id: p.id, product_id: nz(i.productId), product_name: i.productName, quantity: i.quantity, buy_price: i.buyPrice, selling_price: i.sellingPrice, min_stock: i.minStock, unit: i.unit, total: i.total, tank_id: nz(i.tankId), tva_active: i.tvaActive ?? false, tva_rate: i.tvaRate ?? 0 })));
            await db.deletePurchasePayments(p.id);
            if (p.payments?.length) await db.addPurchasePayments(p.payments.map(pay => ({ id: pay.id, purchase_id: p.id, date: pay.date, amount: pay.amount, mode: pay.mode, cheque_number: pay.chequeNumber, bordereau_number: nz(pay.bordereauNumber), account_id: nz(pay.accountId), notes: pay.notes })));
          }
          break;
        case 'DELETE_PURCHASE':
          await db.deletePurchase(action.payload);
          break;

        // ── Expenses ───────────────────────────────────────────────────────
        case 'ADD_EXPENSE':
          await db.addExpense({ id: action.payload.id, date: action.payload.date, category: action.payload.category, amount: action.payload.amount, description: action.payload.description, payment_mode: action.payload.paymentMode, cheque_number: action.payload.chequeNumber, bordereau_number: nz(action.payload.bordereauNumber), account_id: nz(action.payload.accountId), part: expensePartOf(action.payload), paid_by: action.payload.paidBy, recipient: action.payload.recipient, status: action.payload.status, receipt_url: action.payload.receiptUrl || action.payload.receipt, created_by: nz(action.payload.createdBy), brigade_id: nz(action.payload.brigadeId), brigade_justification_id: nz(action.payload.brigadeJustificationId), pompiste_id: nz(action.payload.pompisteId) });
          break;
        case 'UPDATE_EXPENSE':
          await db.updateExpense(action.payload.id, { date: action.payload.date, category: action.payload.category, amount: action.payload.amount, description: action.payload.description, payment_mode: action.payload.paymentMode, cheque_number: action.payload.chequeNumber, bordereau_number: nz(action.payload.bordereauNumber), account_id: nz(action.payload.accountId), part: expensePartOf(action.payload), paid_by: action.payload.paidBy, recipient: action.payload.recipient, status: action.payload.status, receipt_url: action.payload.receiptUrl, brigade_id: nz(action.payload.brigadeId), brigade_justification_id: nz(action.payload.brigadeJustificationId), pompiste_id: nz(action.payload.pompisteId) });
          break;
        case 'DELETE_EXPENSE':
          await db.deleteExpense(action.payload);
          break;

        // ── Inventories ────────────────────────────────────────────────────
        case 'ADD_INVENTORY':
        case 'SAVE_INVENTORY':
          await db.addInventory({ id: action.payload.id, name: action.payload.name, description: action.payload.description, date: action.payload.date, user_name: action.payload.user, type: action.payload.type, status: action.payload.status, fuel_gaps: action.payload.fuelGaps, pump_index_gaps: action.payload.pumpIndexGaps || [], product_gaps: action.payload.productGaps, adjustment_reason: action.payload.adjustmentReason, adjusted_at: nz(action.payload.adjustedAt) });
          break;
        case 'UPDATE_INVENTORY':
          await db.updateInventory(action.payload.id, { name: action.payload.name, status: action.payload.status, fuel_gaps: action.payload.fuelGaps, pump_index_gaps: action.payload.pumpIndexGaps || [], product_gaps: action.payload.productGaps, adjustment_reason: action.payload.adjustmentReason, adjusted_at: nz(action.payload.adjustedAt) });
          break;
        case 'DELETE_INVENTORY':
          await db.deleteInventory(action.payload);
          break;

        // ── Daily Report ───────────────────────────────────────────────────
        case 'ADD_DAILY_REPORT':
          await db.addDailyReport({ id: action.payload.id, date: action.payload.date, fuel_revenue: action.payload.fuelRevenue, shop_revenue: action.payload.shopRevenue, total_expenses: action.payload.totalExpenses, cash_to_deposit: action.payload.cashToDeposit, tank_variations: action.payload.tankVariations, brigade_ids: action.payload.brigadeIds });
          break;

        // ── Settings ───────────────────────────────────────────────────────
        case 'SET_SETTINGS':
          await db.saveSettings({ name: action.payload.name, logo_url: action.payload.logoUrl || action.payload.logo, address: action.payload.address, phone: action.payload.phone, email: action.payload.email, fiscal_id: action.payload.fiscalId, rc: action.payload.rc, fuel_prices: action.payload.fuelPrices, conversion_tables: action.payload.conversionTables, product_categories: action.payload.productCategories, expense_categories: action.payload.expenseCategories, product_units: action.payload.productUnits || DEFAULT_PRODUCT_UNITS, decalage_positif_actif: action.payload.decalagePositifActif, decalage_negatif_actif: action.payload.decalageNegatifActif, decalage_positif_seuil: action.payload.decalagePositifSeuil ?? 0, decalage_negatif_seuil: action.payload.decalageNegatifSeuil ?? 0 });
          break;

        // ── Payroll sub-records ────────────────────────────────────────────
        case 'UPDATE_WORKER_ACOMPTE':
          await db.addWorkerAcompte({ id: action.payload.acompte.id, worker_type: action.payload.workerType, worker_id: action.payload.workerId, date: action.payload.acompte.date, amount: action.payload.acompte.amount, description: action.payload.acompte.description, is_paid: action.payload.acompte.isPaid, month_paid: action.payload.acompte.monthPaid });
          break;
        case 'UPDATE_WORKER_ABSENCE':
          await db.addWorkerAbsence({ id: action.payload.absence.id, worker_type: action.payload.workerType, worker_id: action.payload.workerId, date: action.payload.absence.date, cost: action.payload.absence.cost, description: action.payload.absence.description, is_paid: action.payload.absence.isPaid, month_paid: action.payload.absence.monthPaid });
          break;
        case 'ADD_WORKER_PAYMENT':
          await db.addWorkerPaymentRecord({ id: action.payload.payment.id, worker_type: action.payload.workerType, worker_id: action.payload.workerId, month: action.payload.payment.month, base_salary: action.payload.payment.baseSalary, total_acomptes: action.payload.payment.totalAcomptes, total_absences: action.payload.payment.totalAbsences, bonus_decalage: action.payload.payment.bonusDecalage ?? 0, retenue_decalage: action.payload.payment.retenueDecalage ?? 0, net_salary: action.payload.payment.netSalary, payment_date: action.payload.payment.paymentDate, payment_mode: action.payload.payment.paymentMode, cheque_number: action.payload.payment.chequeNumber, notes: action.payload.payment.notes, is_paid: action.payload.payment.isPaid, paid_days: action.payload.payment.paidDays ?? null, paid_months: action.payload.payment.paidMonths ?? null, decalage_ids: action.payload.payment.decalageIds ?? null, prime_type: nz(action.payload.payment.primeType), prime_value: action.payload.payment.primeValue ?? null, prime_amount: action.payload.payment.primeAmount ?? null });
          break;
        case 'DELETE_WORKER_ACOMPTE':
          await db.deleteWorkerAcompte(action.payload.acompteId);
          break;
        case 'DELETE_WORKER_ABSENCE':
          await db.deleteWorkerAbsence(action.payload.absenceId);
          break;
        case 'DELETE_WORKER_PAYMENT':
          await db.deleteWorkerPaymentRecord(action.payload.paymentId);
          break;
        case 'MARK_PAYMENT_PAID':
          await db.markPaymentPaid(action.payload.paymentId);
          break;

        // ── Supplier sub-records ───────────────────────────────────────────
        case 'ADD_SUPPLIER_APPOINTMENT':
          await db.addSupplierAppointment({ id: action.payload.appointment.id, supplier_id: action.payload.supplierId, purchase_id: nz(action.payload.appointment.purchaseId), date: action.payload.appointment.date, amount: action.payload.appointment.amount, notes: action.payload.appointment.notes, is_paid: action.payload.appointment.isPaid });
          break;
        case 'ADD_SUPPLIER_PAYMENT':
          await db.addSupplierDebtPayment({ id: action.payload.payment.id, supplier_id: action.payload.supplierId, purchase_id: nz(action.payload.payment.purchaseId), delivery_note_id: nz(action.payload.payment.deliveryNoteId), date: action.payload.payment.date, amount: action.payload.payment.amount, total_due: action.payload.payment.totalDue, rest: action.payload.payment.rest, payment_mode: action.payload.payment.paymentMode, cheque_number: action.payload.payment.chequeNumber, notes: action.payload.payment.notes });
          break;

        // ── Client sub-records ─────────────────────────────────────────────
        case 'ADD_CLIENT_APPOINTMENT':
          await db.addClientAppointment({ id: action.payload.appointment.id, client_id: action.payload.clientId, sale_id: nz(action.payload.appointment.saleId), date: action.payload.appointment.date, amount: action.payload.appointment.amount, notes: action.payload.appointment.notes, is_paid: action.payload.appointment.isPaid });
          break;
        case 'ADD_CLIENT_PAYMENT':
          await db.addClientTransaction({ id: action.payload.payment.id, client_id: action.payload.clientId, date: action.payload.payment.date, type: action.payload.payment.type, amount: action.payload.payment.amount, mode: action.payload.payment.mode, receipt_number: action.payload.payment.receiptNumber, receipt_photo_url: action.payload.payment.receiptPhoto, notes: action.payload.payment.notes });
          await applyClientPaymentToAccount(action.payload.clientId, action.payload.payment);
          break;
        case 'UPDATE_CLIENT_PAYMENT':
          await db.updateClientTransaction(action.payload.payment.id, { date: action.payload.payment.date, type: action.payload.payment.type, amount: action.payload.payment.amount, mode: action.payload.payment.mode, receipt_number: action.payload.payment.receiptNumber, receipt_photo_url: action.payload.payment.receiptPhoto, notes: action.payload.payment.notes });
          await applyClientPaymentDelta(action.payload.clientId, action.payload.payment.type, (action.payload.payment.amount || 0) - (action.payload.previousAmount || 0));
          break;
        case 'DELETE_CLIENT_PAYMENT': {
          const { data: goneTx } = await supabase.from('client_transactions').select('type, amount').eq('id', action.payload.paymentId).maybeSingle();
          await db.deleteClientTransaction(action.payload.paymentId);
          if (goneTx) await applyClientPaymentDelta(action.payload.clientId, goneTx.type, -(+goneTx.amount || 0));
          break;
        }

        // ── Product stock ──────────────────────────────────────────────────
        case 'UPDATE_PRODUCT_STOCK':
          // Stock is embedded in the products table; fetch current then update
          // maybeSingle() avoids 406 if product was concurrently deleted
          {
            const { data } = await supabase.from('products').select('stock, buy_price, selling_price').eq('id', action.payload.productId).maybeSingle();
            if (data) {
              await supabase.from('products').update({
                stock: (+data.stock) + action.payload.quantity,
                buy_price: action.payload.buyPrice ?? data.buy_price,
                selling_price: action.payload.sellPrice ?? data.selling_price,
              }).eq('id', action.payload.productId);
            }
          }
          break;

        // ── Drivers ────────────────────────────────────────────────────────
        case 'ADD_DRIVER':
          await db.addDriver({ id: action.payload.id, name: action.payload.name });
          break;
        case 'DELETE_DRIVER':
          await db.deleteDriver(action.payload);
          break;

        // ── Log Activity ───────────────────────────────────────────────────
        case 'LOG_ACTIVITY':
          await db.addActivityLog({ user_id: action.payload.userId, action: action.payload.action, details: action.payload.details });
          break;

        default:
          break;
      }
    } catch (err) {
      console.error('Supabase sync error for action', action.type, err);
    }
  }, [dispatch]);
}
