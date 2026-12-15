/**
 * Small pictures for image artifacts. The artifact's own server sends the
 * image through `GET /api/raw?...&thumb=1` (which refuses one over 2 MB); the
 * browser shrinks it at once and keeps only that copy, per revision, in a
 * bounded cache.
 */

import { downscaleImage } from './downscaleImage';

export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_CACHED = 100;
/** How long a thumbnail of an artifact with no known revision stays cached. */
const UNVERSIONED_TTL_MS = 60_000;

export interface ImageThumbnailSource {
    id: string;
    revision?: number;
    source?: { workspaceId: string; baseUrl?: string };
}

/** Small copies by artifact and revision; a Map's order is the least-recently-used order. */
const cache = new Map<string, Promise<string>>();
/** The newest cached key of each artifact, so an older revision's copy is dropped. */
const latestKey = new Map<string, string>();

const artifactKey = (a: ImageThumbnailSource, ws: string) => `${a.source?.baseUrl ?? ''}|${ws}|${a.id}`;

function thumbnailUrl(a: ImageThumbnailSource, ws: string): string {
    const base = (a.source?.baseUrl ?? '').replace(/\/+$/, '');
    const rev = a.revision === undefined ? '' : `&rev=${a.revision}`;
    return `${base}/api/raw?root=artifact&id=${encodeURIComponent(ws)}&name=${encodeURIComponent(a.id)}&thumb=1${rev}`;
}

async function fetchSmall(url: string): Promise<string> {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Thumbnail ${response.status}`);
    if (Number(response.headers.get('content-length')) > MAX_IMAGE_BYTES) throw new Error('Image too large');
    const blob = await response.blob();
    if (blob.size > MAX_IMAGE_BYTES) throw new Error('Image too large');
    return downscaleImage(blob);
}

/** The small copy (a data URL) of an image artifact; rejects when it cannot be drawn. */
export function loadImageThumbnail(a: ImageThumbnailSource, ws: string): Promise<string> {
    const id = artifactKey(a, ws);
    const key = `${id}|${a.revision ?? ''}`;
    let hit = cache.get(key);
    if (hit) {
        cache.delete(key);
        cache.set(key, hit);
        return hit;
    }
    const older = latestKey.get(id);
    if (older && older !== key) cache.delete(older);
    latestKey.set(id, key);
    hit = fetchSmall(thumbnailUrl(a, ws));
    hit.catch(() => { if (cache.get(key) === hit) cache.delete(key); });
    cache.set(key, hit);
    while (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value as string);
    if (a.revision === undefined) setTimeout(() => cache.delete(key), UNVERSIONED_TTL_MS);
    return hit;
}

export function imageThumbnailCacheSize(): number {
    return cache.size;
}

export function clearImageThumbnailCache(): void {
    cache.clear();
    latestKey.clear();
}
