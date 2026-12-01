-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║  biz_store_save_delta  —  stop uploading 6,2 Mo to change one line        ║
-- ║                                                                          ║
-- ║  MESURÉ le 2026-12-02 sur la base réelle, pendant une vraie session :    ║
-- ║    biz_store_save : 3 appels, 6 097 ms de MOYENNE, 7 312 ms au pire,     ║
-- ║                     soit 91 % du statement_timeout de 8 s.               ║
-- ║    La ligne `biz_store` pèse 6 220 ko et porte `rev = 19138` : elle a    ║
-- ║    donc été réécrite EN ENTIER ~19 000 fois (~119 Go d'écritures).       ║
-- ║                                                                          ║
-- ║  OÙ PARTAIENT CES 6 SECONDES — décomposé, pas supposé :                  ║
-- ║    réécriture de la ligne, TOAST intact ............... 178 ms           ║
-- ║    construire un jsonb de 6,2 Mo et l'écrire .......... 324 ms           ║
-- ║    jsonb_set d'une section ........................... 682 ms           ║
-- ║  L'écriture en base ne coûte donc QUE ~0,3 s. Les ~6 s restantes sont    ║
-- ║  le TRANSPORT des 6,2 Mo depuis le navigateur et leur analyse par        ║
-- ║  PostgREST. Ce n'est pas la base qu'il faut réparer, c'est ce qu'on lui  ║
-- ║  envoie.                                                                 ║
-- ║                                                                          ║
-- ║  CE QUE FAIT CETTE FONCTION                                              ║
-- ║  Elle applique MÉCANIQUEMENT ce que le client a déjà décidé :            ║
-- ║    • `p_upserts` : les lignes changées, remplacées par `id` ;            ║
-- ║    • `p_deletes` : les `id` retirés + les pierres tombales à fusionner ; ║
-- ║    • `p_scalars` : les réglages sans `id` (posPinned, avgCost…).         ║
-- ║  Ajouter une vente de Lavage envoie ~800 octets au lieu de 6 369 071.    ║
-- ║                                                                          ║
-- ║  POURQUOI AUCUNE LOGIQUE DE FUSION ICI — c'est volontaire.               ║
-- ║  `src/lib/bizSync.ts` prévient : « Une seconde implémentation finirait   ║
-- ║  par diverger ». La fusion par horodatage (`_upd`), les pierres          ║
-- ║  tombales et l'arbitrage restent donc DANS bizSync.ts, seuls. Ici on ne  ║
-- ║  fait qu'appliquer un verdict déjà rendu : aucune règle n'est dupliquée. ║
-- ║                                                                          ║
-- ║  CE QUI REND L'OPÉRATION SÛRE                                            ║
-- ║    • `p_base_rev` : même garde-fou qu'avant. Si un autre poste a écrit,  ║
-- ║      on REFUSE et on rend l'état courant — le client fusionne et rejoue. ║
-- ║      Comme la révision correspond, les lignes NON envoyées sont          ║
-- ║      forcément identiques côté serveur : appliquer le delta équivaut     ║
-- ║      exactement à renvoyer l'état complet.                              ║
-- ║    • `for update` : la lecture et l'écriture sont dans la même           ║
-- ║      transaction, donc deux deltas simultanés ne peuvent pas s'entre-    ║
-- ║      perdre.                                                            ║
-- ║    • La fonction REND le compte de lignes de chaque collection. Le       ║
-- ║      client le compare au sien et, au moindre écart, refait un           ║
-- ║      enregistrement COMPLET : un bug de calcul de delta se répare donc   ║
-- ║      tout seul au lieu de corrompre l'état en silence.                   ║
-- ║    • `biz_store_save` (complet) reste en place : premier envoi, bases    ║
-- ║      non migrées, conflits et écart de comptes passent toujours par lui. ║
-- ║                                                                          ║
-- ║  Idempotent : CREATE OR REPLACE.                                         ║
-- ╚══════════════════════════════════════════════════════════════════════════╝

CREATE OR REPLACE FUNCTION public.biz_store_save_delta(
  p_id       text,
  p_base_rev bigint,
  p_upserts  jsonb DEFAULT '{}'::jsonb,
  p_deletes  jsonb DEFAULT '{}'::jsonb,
  p_scalars  jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public'
AS $function$
DECLARE
  v_state    jsonb;
  v_cur_rev  bigint;
  v_new_rev  bigint;
  v_counts   jsonb;
  v_module   text;
  v_coll     text;
  v_key      text;
  v_rows     jsonb;
  v_existing jsonb;
  v_keep     jsonb;
  v_ids      jsonb;
  v_tombs    jsonb;
BEGIN
  -- Lecture + écriture dans la même transaction : deux deltas concurrents ne
  -- peuvent pas se perdre l'un l'autre.
  SELECT state, rev INTO v_state, v_cur_rev
    FROM public.biz_store WHERE id = p_id FOR UPDATE;

  -- Rien à patcher : l'appelant doit faire un envoi complet.
  IF v_state IS NULL OR jsonb_typeof(v_state) <> 'object' THEN
    RETURN jsonb_build_object('ok', false, 'needFull', true,
      'error', 'État absent : enregistrement complet requis');
  END IF;

  -- Un delta n'a de sens que sur la révision EXACTE sur laquelle il a été bâti.
  IF p_base_rev IS NULL OR v_cur_rev IS DISTINCT FROM p_base_rev THEN
    RETURN jsonb_build_object('ok', false, 'conflict', true,
      'rev', v_cur_rev, 'state', v_state);
  END IF;

  -- ── 1. lignes changées : remplacées par `id`, les nouvelles en tête ──────
  FOR v_module IN SELECT jsonb_object_keys(coalesce(p_upserts, '{}'::jsonb)) LOOP
    IF jsonb_typeof(p_upserts -> v_module) <> 'object' THEN CONTINUE; END IF;
    FOR v_coll IN SELECT jsonb_object_keys(p_upserts -> v_module) LOOP
      v_rows := p_upserts -> v_module -> v_coll;
      IF jsonb_typeof(v_rows) <> 'array' THEN CONTINUE; END IF;

      v_existing := v_state -> v_module -> v_coll;
      IF v_existing IS NULL OR jsonb_typeof(v_existing) <> 'array' THEN
        v_existing := '[]'::jsonb;
      END IF;

      -- On garde les lignes que le delta ne remplace pas…
      SELECT coalesce(jsonb_agg(x), '[]'::jsonb) INTO v_keep
        FROM jsonb_array_elements(v_existing) x
       WHERE NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements(v_rows) r
          WHERE r ->> 'id' IS NOT NULL AND r ->> 'id' = x ->> 'id'
       );

      -- …et les lignes envoyées passent devant (l'ordre « plus récent en
      -- tête » de l'application ; de toute façon `mergeRows` retrie à chaque
      -- fusion, l'ordre ne porte aucun sens métier).
      v_state := jsonb_set(v_state, ARRAY[v_module, v_coll], v_rows || v_keep, true);
    END LOOP;
  END LOOP;

  -- ── 2. suppressions : retrait des `id` + fusion des pierres tombales ────
  FOR v_module IN SELECT jsonb_object_keys(coalesce(p_deletes, '{}'::jsonb)) LOOP
    IF jsonb_typeof(p_deletes -> v_module) <> 'object' THEN CONTINUE; END IF;
    v_ids   := p_deletes -> v_module -> 'ids';
    v_tombs := p_deletes -> v_module -> 'tombstones';

    IF jsonb_typeof(v_ids) = 'array' AND jsonb_array_length(v_ids) > 0
       AND jsonb_typeof(v_state -> v_module) = 'object' THEN
      FOR v_coll IN SELECT jsonb_object_keys(v_state -> v_module) LOOP
        v_existing := v_state -> v_module -> v_coll;
        IF jsonb_typeof(v_existing) = 'array' THEN
          SELECT coalesce(jsonb_agg(x), '[]'::jsonb) INTO v_keep
            FROM jsonb_array_elements(v_existing) x
           WHERE NOT EXISTS (
             SELECT 1 FROM jsonb_array_elements_text(v_ids) d WHERE d = x ->> 'id'
           );
          v_state := jsonb_set(v_state, ARRAY[v_module, v_coll], v_keep, true);
        END IF;
      END LOOP;
    END IF;

    IF jsonb_typeof(v_tombs) = 'object' THEN
      v_state := jsonb_set(v_state, ARRAY[v_module, 'deletedIds'],
        coalesce(v_state -> v_module -> 'deletedIds', '{}'::jsonb) || v_tombs, true);
    END IF;
  END LOOP;

  -- ── 3. réglages sans `id` (posPinned, avgCostEnabled, rappelConfig…) ────
  FOR v_module IN SELECT jsonb_object_keys(coalesce(p_scalars, '{}'::jsonb)) LOOP
    IF jsonb_typeof(p_scalars -> v_module) <> 'object' THEN CONTINUE; END IF;
    FOR v_key IN SELECT jsonb_object_keys(p_scalars -> v_module) LOOP
      v_state := jsonb_set(v_state, ARRAY[v_module, v_key],
                           p_scalars -> v_module -> v_key, true);
    END LOOP;
  END LOOP;

  UPDATE public.biz_store
     SET state = v_state, rev = rev + 1, updated_at = now()
   WHERE id = p_id
  RETURNING rev INTO v_new_rev;

  -- Compte de lignes par collection : le client le compare au sien et refait un
  -- envoi complet au moindre écart. C'est le filet qui empêche un delta mal
  -- calculé de corrompre l'état sans que personne ne le voie.
  SELECT coalesce(jsonb_object_agg(m, colls), '{}'::jsonb) INTO v_counts
    FROM (
      SELECT s.mk AS m, jsonb_object_agg(c.ck, jsonb_array_length(c.cv)) AS colls
        FROM jsonb_each(v_state) s(mk, mv), jsonb_each(s.mv) c(ck, cv)
       WHERE jsonb_typeof(c.cv) = 'array'
       GROUP BY s.mk
    ) t;

  RETURN jsonb_build_object('ok', true, 'rev', v_new_rev, 'counts', v_counts);
END;
$function$;

GRANT EXECUTE ON FUNCTION public.biz_store_save_delta(text, bigint, jsonb, jsonb, jsonb)
  TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
