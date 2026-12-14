/**
 * ─── Image d'un bucket Supabase, affichée quoi qu'il arrive ─────────────────────
 *
 * Les photos de produits sont bien dans le bucket « products », mais leur
 * adresse publique (`/storage/v1/object/public/…`) ne s'affiche pas quand :
 *   • le bucket n'est pas PUBLIC (créé privé dans le tableau de bord) — le
 *     serveur répond 400 et l'image apparaît cassée ;
 *   • l'adresse enregistrée vise un autre projet Supabase (ancienne URL).
 *
 * Ici, l'adresse est d'abord ramenée au projet courant ; si elle échoue, la
 * photo est relue avec la session de l'utilisateur connecté (lien signé) —
 * ce qui marche pour un bucket privé dès que la lecture est permise. Rien à
 * changer côté base.
 */
import React, { useEffect, useState } from 'react';
import { supabase, getPublicUrl } from '../lib/supabase';

const STORAGE_PATH = /\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/?#]+)\/([^?#]+)/;

/** Bucket et chemin d'une adresse de stockage, ou `null` (lien externe, image intégrée). */
export function storageRef(raw?: string | null): { bucket: string; path: string } | null {
  const v = (raw || '').trim();
  if (!v || /^(data:|blob:)/i.test(v)) return null;
  const m = v.match(STORAGE_PATH);
  if (m) return { bucket: decodeURIComponent(m[1]), path: decodeURIComponent(m[2]) };
  if (/^https?:/i.test(v)) return null;
  // Simple chemin : « products/x.webp » ou « x.webp » (bucket products par défaut).
  const clean = v.replace(/^\/+/, '');
  const [first, ...rest] = clean.split('/');
  if (rest.length && /^(products|product-images)$/.test(first)) return { bucket: first, path: rest.join('/') };
  return { bucket: 'products', path: clean };
}

/** Adresse publique dans le projet COURANT (ou l'adresse telle quelle). */
export function displayUrl(raw?: string | null): string | undefined {
  const v = (raw || '').trim();
  if (!v) return undefined;
  const ref = storageRef(v);
  return ref ? getPublicUrl(ref.bucket, ref.path) : v;
}

const signedCache = new Map<string, Promise<string | null>>();
function signedUrl(bucket: string, path: string): Promise<string | null> {
  const key = `${bucket}/${path}`;
  let p = signedCache.get(key);
  if (!p) {
    p = (async () => {
      const { data, error } = await supabase.storage.from(bucket).createSignedUrl(path, 60 * 60 * 24);
      if (!error && data?.signedUrl) return data.signedUrl;
      // Dernier recours : téléchargement authentifié.
      const dl = await supabase.storage.from(bucket).download(path);
      return !dl.error && dl.data ? URL.createObjectURL(dl.data) : null;
    })().catch(() => null);
    p.then(v => { if (!v) signedCache.delete(key); });
    signedCache.set(key, p);
  }
  return p;
}

/** Retient les adresses publiques qui ont échoué : on passe directement au lien signé. */
const publicFailed = new Set<string>();

type Props = Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'src'> & {
  src?: string | null;
  /** Affiché si l'image ne peut vraiment pas être lue. */
  fallback?: React.ReactNode;
};

export function StorageImage({ src, fallback = null, onError, ...rest }: Props) {
  const ref = storageRef(src);
  const first = displayUrl(src);
  const refKey = ref ? `${ref.bucket}/${ref.path}` : '';
  const [url, setUrl] = useState<string | undefined>(() => (refKey && publicFailed.has(refKey) ? undefined : first));
  const [stage, setStage] = useState<'public' | 'signed' | 'failed'>(refKey && publicFailed.has(refKey) ? 'signed' : 'public');

  useEffect(() => {
    if (refKey && publicFailed.has(refKey)) { setUrl(undefined); setStage('signed'); }
    else { setUrl(first); setStage('public'); }
  }, [first, refKey]);

  useEffect(() => {
    if (stage !== 'signed' || !ref) return;
    let alive = true;
    signedUrl(ref.bucket, ref.path).then(u => {
      if (!alive) return;
      if (u) setUrl(u); else setStage('failed');
    });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage, refKey]);

  if (!first || stage === 'failed') return <>{fallback}</>;
  if (!url) return <>{fallback}</>;
  return (
    <img
      {...rest}
      src={url}
      onError={e => {
        if (stage === 'public' && ref) { publicFailed.add(refKey); setStage('signed'); setUrl(undefined); }
        else setStage('failed');
        onError?.(e);
      }}
    />
  );
}
