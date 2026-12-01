# Incident de démarrage du 2026-12-02 — cause mesurée et correctif

« Erreur de chargement : app_bootstrap_phase1 : Backend cooling down; retry in
30 seconds » / « Le chargement initial a échoué. »

Le même symptôme est réapparu **sur un projet Supabase neuf**. C'est le fait
important : changer de projet n'y avait rien changé, donc la cause n'était pas
l'instance précédente. Elle était dans le code et dans la forme des requêtes.

---

## 1. Ce que disent les journaux fournis

Export Postgres du 2026-12-01, 100 enregistrements (fenêtre 16:14–16:47 UTC) :

| Nb | Code | Message |
|---|---|---|
| 52 | `57014` | `canceling statement due to statement timeout` |
| 17 | `08006` | `could not receive data from client: Connection reset by peer` |
| 10 | `57P01` | `terminating connection due to administrator command` |
| 3 | `57P03` | `the database system is starting up` |
| — | — | `received fast shutdown request`, `aborting any active transactions` |

La base n'était pas seulement lente : elle a été **arrêtée et redémarrée** sous
la charge. Les journaux ne portent pas le texte des requêtes annulées ; la suite
a donc été mesurée directement sur la base.

## 2. Mesures sur la base réelle (le point décisif)

| Fait mesuré | Valeur |
|---|---|
| `app_bootstrap_phase2()` — une seule instruction | **5 646 ko de JSON, 7,06 s** |
| `statement_timeout` du rôle `authenticated` | **8 s** |
| `statement_timeout` du rôle `anon` | 3 s |
| Instance | `shared_buffers` 224 Mo · `effective_cache_size` 384 Mo · **`work_mem` 2,1 Mo** · `max_connections` 60 |
| `app_bootstrap_phase1()` | 31 ko, **274 ms** — jamais en cause |
| `biz_store` | **1 ligne de 6,1 Mo** de JSON |

**Il restait 0,94 s de marge.** Une connexion simultanée, une écriture, un
checkpoint ou un cache froid suffisait à faire dépasser les 8 s, et Postgres
annulait la requête : `57014`. D'où les 52 annulations.

Répartition des 5 646 ko (les cinq premières tables = **85,7 %**) :

| Table | Lignes | Charge | Par ligne |
|---|---|---|---|
| `brigade_accounting` | 116 | 1 399 ko (24,8 %) | **12 ko** |
| `brigade_accounting_justifications` | 2 969 | 1 381 ko (24,5 %) | 0,5 ko |
| `treasury_transactions` | 1 748 | 787 ko (13,9 %) | 0,45 ko |
| `brigades` | 112 | 715 ko (12,7 %) | **6,4 ko** |
| `tpe_transactions` | 1 081 | 555 ko (9,8 %) | 0,5 ko |

Les lignes larges sont de la donnée métier légitime (`nozzle_summary` 2,9 ko/ligne,
`start/end_nozzle_indices` 1,3 ko chacune…). Les 5,5 Mo sont réels : le défaut
n'est pas leur existence, c'est de les demander **en une seule instruction**.

## 3. Pourquoi la connexion mourait sur une lecture d'arrière-plan

Le disjoncteur de lecture ajouté en `a2816f1` était **unique et partagé par
toutes les lectures**. Deux échecs n'importe où ouvraient le circuit 30 s pour
**tout**. Donc une phase 2 d'arrière-plan annulée à 8 s faisait refuser la
lecture suivante — `app_bootstrap_phase1`, 31 ko / 274 ms — avec « Backend
cooling down ». Le message accusait la requête qui n'avait rien fait.

Deux autres charges inutiles tournaient encore côté base :

- **`app_tables_fingerprint`** sérialisait en texte **chaque ligne de chaque
  table demandée**, triait ce texte, l'agrégeait et le hachait — par table, à
  chaque sondage. Plus aucun client ne l'appelait, mais tant qu'elle existait un
  onglet resté ouvert sur un ancien paquet pouvait remettre la base à terre.
- **`tpe_transactions` n'avait aucun index sur `date`** alors que la phase 2 la
  trie par `date DESC` : tri sur disque à chaque démarrage, avec 2,1 Mo de `work_mem`.

## 4. Le correctif

### a) `supabase/optimizations/bootstrap_slices.sql`

`app_bootstrap_slice(text[])` ne renvoie **que les tables demandées**. Le client
demande les mêmes 33 tables en 5 instructions au lieu d'une.

| Tranche | Contenu | Taille mesurée |
|---|---|---|
| 1 | `brigade_accounting` | 1 399 ko |
| 2 | `brigade_accounting_justifications` | 1 381 ko |
| 3 | `treasury_transactions`, `tpe_transactions` | 1 342 ko |
| 4 | `brigades`, assignations, banques, alertes, décalages | 841 ko |
| 5 | les 24 tables restantes | 683 ko |

- **Données identiques.** Chaque table garde EXACTEMENT le tri et les plafonds
  de la phase 2. L'union des tranches a été comparée clé par clé à
  `app_bootstrap_phase2()` : **33/33 clés identiques, 5 646 ko = 5 646 ko**.
  Aucun solde, aucun total, aucun calcul ne change.
- `SECURITY INVOKER`, `STABLE`, lecture seule : la RLS s'applique comme pour une
  lecture directe.
- **Liste blanche figée** dans la fonction : un nom inconnu est ignoré, jamais
  interpolé — aucune injection, et impossible de la pointer sur une autre table.
- **Additif** : `app_bootstrap_phase1/2` restent en place, donc un navigateur
  encore sur un ancien paquet continue de fonctionner sans rien changer.

Le même fichier **supprime `app_tables_fingerprint`** (un onglet périmé reçoit
`PGRST202`, que le client traite déjà comme « RPC absente ») et **crée
`idx_tpe_date`** sur `tpe_transactions (date DESC)`.

### b) `src/store/AppContext.tsx`

- `PHASE2_SLICES` : les 4 grosses tranches sont écrites, la dernière est
  **calculée** depuis `PHASE2_KEYS`. Ajouter une table à la phase 2 la met donc
  d'office dans une tranche — impossible de l'oublier silencieusement.
- `q()` sert depuis le bundle **quand la clé y est**, et non « dès que le bundle
  existe ». Une tranche en échec omet ses clés, et ces tables-là sont relues une
  par une avec leur statut propre : une tranche perdue ne se fait jamais passer
  pour une liste vide réussie.
- Les comptabilités de brigade exigent **les deux** clés (comptabilités *et*
  justifications). Avec une seule, la jointure rendrait des comptabilités sans
  leurs justifications — on repasse alors par le chargeur atomique.
- Le marquage « 32 ressources prêtes d'un bloc » est supprimé : chaque
  ressource est marquée quand elle est réellement servie.

### c) `src/lib/requestGate.ts` + `src/lib/supabase.ts`

Deux disjoncteurs au lieu d'un :

- `criticalReads` — `get_my_role` et `app_bootstrap_phase1` ;
- `backendReads` — tranches de phase 2, pages de tables, sondages.

Une lecture de fond en échec ne peut donc plus interdire la connexion. La
protection reste entière : si la base est vraiment tombée, la phase 1 échoue
d'elle-même et ouvre son propre circuit. `app_bootstrap_slice` est déclarée
comme RPC de **lecture** (budget de lecture, déduplication, rejouabilité) — sans
cela un POST de lecture serait traité comme une écriture « unsafe ».

`src/lib/circuitIsolation.test.ts` verrouille précisément ce comportement : deux
échecs de lecture en masse ouvrent le circuit « masse » et **ne touchent pas** au
circuit critique. Si ce test casse un jour, une lecture d'arrière-plan peut de
nouveau mettre les utilisateurs dehors.

## 5. Résultat mesuré

| | Avant | Après |
|---|---|---|
| Instructions pour la phase 2 | 1 | 5 |
| Plus grosse instruction | 5 646 ko | 1 399 ko |
| Durée (instance saine) | **7 061 ms** | **142–192 ms par tranche** |
| Marge sous les 8 s | 0,94 s | ~40× |
| Hachage intégral des tables | présent | supprimé |
| Tri sur disque de `tpe_transactions` | oui | indexé |

## 6. Ce qui n'est PAS réglé par ce correctif — à savoir

- **L'instance précédente (`boevubahaxsoqbvazgtt`) est en très mauvais état.**
  Mesurée pendant l'incident, elle met **234 s** pour la tranche 1 et 36 s pour
  la tranche 5, alors que la même chose prend 142–192 ms sur l'instance neuve, et
  elle refuse par moments les connexions (`ECHECKOUTTIMEOUT`). Une partie de
  cette charge vient des mesures de cette session. Le profil (7 s → 234 s pour
  le même travail) **ressemble** à un budget d'E/S de palier gratuit épuisé,
  mais ce n'est pas démontré ici. C'est la raison de fond pour laquelle le
  déménagement vers un projet neuf a son intérêt, en plus du correctif.
- **`biz_store` reste une ligne de 6,1 Mo.** `BizContext` ne la relit que si sa
  `rev` a changé, donc elle n'est pas sur le chemin du démarrage ; mais à cette
  taille elle reste un risque de dépassement le jour où elle est relue sur un
  réseau lent. Le découper (comme `biz_products` l'a été) est la suite logique.
- **`statement_timeout` n'a pas été touché.** L'allonger aurait masqué le défaut
  et laissé des requêtes lentes occuper les connexions d'une petite instance.
- **Les calculs de solde n'ont pas été modifiés**, volontairement : le correctif
  ne change que le découpage du transport, et l'égalité des 33 clés le prouve.

## 7. Vérifications passées

- `npx tsc --noEmit` → **0 erreur**
- `npm run build` → **succès** (10,26 s)
- Suite complète (`*.test.ts` / `*.test.tsx` via `tsx`) → **37 fichiers, 0 échec**,
  dont `circuitIsolation.test.ts` (nouveau), `requestGate.test.ts` et
  `startupTransport.test.ts`
- Égalité tranches ⇄ `app_bootstrap_phase2()` sur la base réelle : **33/33 clés
  identiques**
- REST avec la clé anonyme : `app_bootstrap_phase1` 200, `app_bootstrap_slice`
  200, `app_tables_fingerprint` → `PGRST202` (bien supprimée)
- Images : logo et facture servis en 200 depuis le nouveau projet

## 8. Deuxième défaut, trouvé APRÈS correction du démarrage

Une fois le démarrage réparé, `pg_stat_statements` a montré la requête la plus
lente du projet — et ce n'était pas une lecture :

| Requête | Appels | Moyenne | Pire | % des 8 s |
|---|---|---|---|---|
| **`biz_store_save`** | 3 | **6 097 ms** | **7 312 ms** | **91 %** |
| `app_bootstrap_slice` (le correctif) | 15 | 451 ms | 2 527 ms | 32 % |
| lecture `biz_store` | 3 | 770 ms | 1 717 ms | 21 % |
| lecture `biz_products` | 3 | 489 ms | 1 315 ms | 16 % |

`biz_store_save` réécrivait la ligne **entière** à chaque modification. La ligne
pèse 6 220 ko et portait `rev = 19138` : ~19 000 réécritures complètes, soit
~119 Go d'écritures cumulées. C'est très probablement ce qui a épuisé le budget
d'E/S évoqué au point 6.

### Où partaient ces 6 secondes (décomposé, transaction annulée)

| Opération | Durée |
|---|---|
| réécriture de la ligne, TOAST intact | 178 ms |
| construire un jsonb de 6,2 Mo et l'écrire | **324 ms** |
| `jsonb_set` d'une section | 682 ms |

**L'écriture en base ne coûte que ~0,3 s.** Les ~6 s restantes étaient le
TRANSPORT des 6,2 Mo depuis le navigateur et leur analyse par PostgREST. Le
premier chiffrage (3 889 ms) était faussé : il incluait un `::text` +
`replace()` + `::jsonb` sur 6 Mo, c'est-à-dire mon propre outil de mesure.

Conséquence directe : **il ne faut PAS restructurer l'historique financier en
tables.** Il suffit de ne plus envoyer 6,2 Mo. Le correctif est donc bien plus
petit et bien moins risqué que l'extraction envisagée.

### Le correctif — `supabase/optimizations/biz_store_delta.sql` + `src/lib/bizDelta.ts`

`biz_store_save_delta(p_id, p_base_rev, p_upserts, p_deletes, p_scalars)` applique
**mécaniquement** ce que le client a déjà décidé : lignes changées remplacées par
`id`, `id` retirés, réglages sans `id`. Ajouter une vente envoie **~800 octets au
lieu de 6 369 071**.

- **Aucune règle de fusion dupliquée.** `bizSync.ts` prévient qu'« une seconde
  implémentation finirait par diverger » : l'arbitrage par `_upd` et les pierres
  tombales restent donc chez lui, seuls. Le serveur n'applique qu'un verdict.
- **`p_base_rev` garde son rôle.** Révision périmée → refus + état rendu →
  l'appelant fusionne et rejoue, comme avant. Puisque la révision correspond,
  les lignes non envoyées sont forcément identiques des deux côtés : appliquer
  le delta équivaut exactement à renvoyer tout l'état.
- **Trois garde-fous rendent `null` (envoi complet)** : pas de base connue ; une
  clé de module inconnue a changé (ajouter une collection sans l'inscrire ne
  peut donc PAS la faire disparaître) ; delta qui n'économise plus la moitié.
- **Filet anti-corruption** : la fonction rend le compte de lignes de chaque
  collection, le client le compare au sien et **réécrit tout** au moindre écart.
  Un calcul de delta fautif se répare donc seul au lieu de s'installer en silence.
- `biz_store_save` (complet) reste en place : premier envoi, bases non migrées,
  conflits et écart de comptes passent toujours par lui.

### Vérifié sur la vraie ligne de 6,2 Mo (transaction annulée)

| Contrôle | Résultat |
|---|---|
| delta appliqué | `ok = true` en **808 ms** (contre 6 097 ms) |
| `lavage.sales` | 2 850 → **2 851** |
| `lavage.reparations` / `cafeteria.sales` | 2 318 / 792 — **inchangés** |
| état APRÈS delta, sonde retirée | md5 `70d741aa…` |
| état d'origine | md5 `70d741aa…` — **identique** |
| révision périmée | `conflict = true` (refusée, jamais appliquée) |
| `p_base_rev` nul | refusé (`needFull`) |
| après annulation | `rev=19138`, `bytes=6369071` — données intactes |

Le test unitaire `src/lib/bizDelta.test.ts` couvre ajouts, modifications,
suppressions, pierres tombales, réglages, retri, vérification des comptes et les
trois garde-fous.

### Troisième défaut : le delta ne partait jamais — 6,2 Mo à CHAQUE ouverture

Le correctif ci-dessus livré, la vérification en production a montré que la
fonction différentielle n'était **jamais appelée** : `biz_store_save_delta`,
0 appel ; `biz_store_save` (complet), 4 appels à 5 802 ms de moyenne.

La base du delta était `lastSavedRef`, qui n'est posée au chargement que si
`JSON.stringify(merged) === JSON.stringify(remote)`. Or cette comparaison est
TEXTUELLE, et `mergeModuleState` retrie les collections et complète les clés
manquantes : le texte diffère donc presque toujours, même quand rien n'a changé.
La base valait `null`, et le `scheduleSave(0)` de fin d'hydratation repartait en
envoi COMPLET — **6,2 Mo écrits à chaque ouverture de l'application**, sans
aucun travail hors ligne à rattraper.

Le delta, lui, compare ligne par ligne **par `id`** : un changement d'ordre ne
produit aucune différence. Il suffisait donc de lui donner la bonne base.

`serverStateRef` porte désormais l'état que le serveur tient à `revRef`, posé à
trois endroits : à l'hydratation, dans `pull()` et après chaque envoi réussi.
C'est une référence À PART de `lastSavedRef` volontairement : ce dernier répond
aussi à « reste-t-il du travail à envoyer ? », et le détourner aurait marqué
chaque ouverture comme « non enregistrée », donc déclenché un envoi inutile qui
incrémente `rev` et force les autres postes à retélécharger 6,2 Mo.

Une base périmée ne peut rien corrompre : `baseRev` est vérifiée côté serveur,
qui refuse et rend son état — on fusionne et on rejoue, comme avant.

## 9. Ce qui reste, mesuré et non corrigé

- **La LECTURE du blob reste 6,2 Mo** (1 717 ms au pire, 21 % du budget). Elle
  est protégée par la révision — le blob n'est relu que si `rev` a changé — mais
  comme chaque delta incrémente `rev`, un second poste ouvert retélécharge les
  6,2 Mo à chaque modification du premier. Ce comportement **n'a pas empiré**
  (il était identique avant), mais c'est désormais le plus gros coût restant du
  module. Le corriger demande de sortir `lavage.reparations` (2 445 ko) et
  `lavage.sales` (2 342 ko) du blob vers leur propre table, comme
  `biz_products` l'a été : c'est la suite logique, et elle touche de la donnée
  financière, donc elle mérite sa propre intervention.
- **`lavage.products` (499 ko) double `biz_products`** (table de 888 lignes, qui
  fait autorité). La copie dans le blob est le filet documenté par
  `bizProducts.ts` ; la retirer allégerait de 8 % mais casserait ce repli.

## 10. Retour arrière

- SQL (démarrage) : `DROP FUNCTION public.app_bootstrap_slice(text[]);` — le
  client retombe alors seul sur les lectures table par table.
  `app_bootstrap_phase2` est toujours là. Pour revenir aussi à l'ancien
  sondage : rejouer `supabase/optimizations/bootstrap_rpc.sql`.
- SQL (enregistrement) :
  `DROP FUNCTION public.biz_store_save_delta(text, bigint, jsonb, jsonb, jsonb);`
  — `saveBizStoreDelta` reçoit alors « fonction absente », rend `needFull`, et
  l'envoi COMPLET par `biz_store_save` reprend tel quel. Aucune donnée à
  reconstruire.
- Code : révocation normale du commit ; les deux replis sont déjà intégrés.
