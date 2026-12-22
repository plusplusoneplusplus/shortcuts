/**
 * Small pictures for image artifacts. The artifact's own server sends the image through `GET /api/raw?...&thumb=1`
 * (which refuses one over 2 MB); the browser shrinks it at once and keeps only that copy, per revision, in a bounded
 * cache.
 */

import { downscaleImage } from './downscaleImage';
import { tr } from '../../../i18n';

export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_CACHED = 100;
/** Total size of the kept copies (data URL characters), so many large copies cannot pile up. */
const MAX_CACHED_CHARS = 4_000_000;
/** The widest copy kept: a full-width card on a dense screen. */
const MAX_THUMB_WIDTH = 640;
const WIDTH_STEPS = [160, 320, MAX_THUMB_WIDTH];
/** How long a thumbnail of an artifact with no known revision stays cached. */
const UNVERSIONED_TTL_MS = 60_000;

export interface ImageThumbnailSource {
    id: string;
    revision?: number;
    source?: { workspaceId: string; baseUrl?: string };
}

/** Small copies by artifact, revision and size; a Map's order is the least-recently-used order. */
const cache = new Map<string, Promise<string>>();
const sizes = new Map<string, number>();
/** The newest revision of each artifact seen, so an older revision's copies are dropped. */
const latestRevision = new Map<string, string>();

function drop(key: string): void {
    cache.delete(key);
    sizes.delete(key);
}

/** Drops the least recently used copies until both bounds hold (the newest entry always stays). */
function trim(): void {
    let total = 0;
    for (const n of sizes.values()) total += n;
    for (const key of [...cache.keys()]) {
        if (cache.size <= 1 || (cache.size <= MAX_CACHED && total <= MAX_CACHED_CHARS)) break;
        total -= sizes.get(key) ?? 0;
        drop(key);
    }
}

const artifactKey = (a: ImageThumbnailSource, ws: string) => `${a.source?.baseUrl ?? ''}|${ws}|${a.id}`;

function thumbnailUrl(a: ImageThumbnailSource, ws: string): string {
    const base = (a.source?.baseUrl ?? '').replace(/\/+$/, '');
    const rev = a.revision === undefined ? '' : `&rev=${a.revision}`;
    return `${base}/api/raw?root=artifact&id=${encodeURIComponent(ws)}&name=${encodeURIComponent(a.id)}&thumb=1${rev}`;
}

/** The copy width for a tile `width` CSS px wide: its device pixels, rounded up to a step (so tiles share copies), at most 640. */
export function copyWidthFor(width: number, pixelRatio = globalThis.devicePixelRatio || 1): number {
    const needed = width * pixelRatio;
    return WIDTH_STEPS.find(step => step >= needed) ?? MAX_THUMB_WIDTH;
}

async function fetchSmall(url: string, maxWidth: number): Promise<string> {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Thumbnail ${response.status}`);
    if (Number(response.headers.get('content-length')) > MAX_IMAGE_BYTES) throw new Error(tr('projects.imageTooLarge'));
    const blob = await response.blob();
    if (blob.size > MAX_IMAGE_BYTES) throw new Error(tr('projects.imageTooLarge'));
    return downscaleImage(blob, maxWidth);
}

/** The small copy (a data URL) of an image artifact; rejects when it cannot be drawn. */
export function loadImageThumbnail(a: ImageThumbnailSource, ws: string, tileWidth = 84): Promise<string> {
    const id = artifactKey(a, ws);
    const copyWidth = copyWidthFor(tileWidth);
    const key = `${id}|${a.revision ?? ''}|${copyWidth}`;
    const hit = cache.get(key);
    if (hit) {
        cache.delete(key);
        cache.set(key, hit);
        return hit;
    }
    // A new revision drops the older revision's copies.
    const revisionKey = `${id}|${a.revision ?? ''}`;
    const older = latestRevision.get(id);
    if (older && older !== revisionKey) for (const k of [...cache.keys()]) if (k.startsWith(`${older}|`)) drop(k);
    latestRevision.set(id, revisionKey);
    const pending = fetchSmall(thumbnailUrl(a, ws), copyWidth);
    pending.then(src => { if (cache.get(key) === pending) { sizes.set(key, src.length); trim(); } }, () => { if (cache.get(key) === pending) drop(key); });
    cache.set(key, pending);
    trim();
    if (a.revision === undefined) setTimeout(() => drop(key), UNVERSIONED_TTL_MS);
    return pending;
}

export function imageThumbnailCacheSize(): number {
    return cache.size;
}

export function imageThumbnailCacheChars(): number {
    let total = 0;
    for (const n of sizes.values()) total += n;
    return total;
}

export function clearImageThumbnailCache(): void {
    cache.clear();
    sizes.clear();
    latestRevision.clear();
}
