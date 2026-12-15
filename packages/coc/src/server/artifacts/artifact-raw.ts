/**
 * The bytes and headers `GET /api/raw?root=artifact` serves.
 *
 * Active content (HTML, SVG) is served under a CSP `sandbox` with network
 * access blocked, so opening the raw URL directly gets the same isolation as
 * the dashboard's sandboxed iframe: scripts run in an opaque origin and cannot
 * reach CoC's API, its cookies or the internet.
 */

import { artifactKindOf, type ArtifactKind } from './artifact-types';
import type { CanvasRecord } from '../canvas/canvas-store';

/** Isolation for HTML and SVG: own opaque origin, inline scripts and styles only, no network. */
export const ACTIVE_ARTIFACT_CSP = [
    'sandbox allow-scripts',
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    'img-src data: blob:',
    'font-src data:',
    'media-src data: blob:',
].join('; ');

const TEXT_TYPES: Record<Exclude<ArtifactKind, 'image'>, { contentType: string; extension: string }> = {
    markdown: { contentType: 'text/markdown; charset=utf-8', extension: 'md' },
    code: { contentType: 'text/plain; charset=utf-8', extension: 'txt' },
    svg: { contentType: 'image/svg+xml; charset=utf-8', extension: 'svg' },
    excalidraw: { contentType: 'application/json; charset=utf-8', extension: 'excalidraw' },
    html: { contentType: 'text/html; charset=utf-8', extension: 'html' },
};

const IMAGE_EXTENSIONS: Record<string, string> = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
};

export interface ArtifactRawResponse {
    body: Buffer;
    headers: Record<string, string>;
}

/** The raw response for a stored artifact, or null when the record is not one (or its image is unreadable). */
export function artifactRawResponse(record: CanvasRecord, download: boolean): ArtifactRawResponse | null {
    const kind = artifactKindOf(record);
    if (!kind) return null;
    let body: Buffer;
    let contentType: string;
    let extension: string;
    if (kind === 'image') {
        extension = IMAGE_EXTENSIONS[record.mimeType ?? ''];
        if (!extension) return null;
        contentType = record.mimeType!;
        body = Buffer.from(record.content, 'base64');
    } else {
        ({ contentType, extension } = TEXT_TYPES[kind]);
        body = Buffer.from(record.content, 'utf8');
    }
    const headers: Record<string, string> = {
        'Content-Type': contentType,
        'Content-Length': String(body.length),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
    };
    if (kind === 'html' || kind === 'svg') headers['Content-Security-Policy'] = ACTIVE_ARTIFACT_CSP;
    if (download) headers['Content-Disposition'] = `attachment; filename="${record.id}.${extension}"`;
    return { body, headers };
}

/** Largest image a thumbnail request serves; the dashboard shrinks it in the browser. */
export const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;

export type ArtifactThumbnailResponse =
    | { status: 200; body: Buffer; headers: Record<string, string> }
    | { status: 304 | 404 | 413; headers: Record<string, string> };

/**
 * The response to `&thumb=1`: the image bytes with a revision ETag so a
 * browser asks again cheaply and gets 304 until the artifact changes. Only
 * images up to {@link MAX_THUMBNAIL_BYTES} qualify; a larger one gets 413
 * (the base64 length gives its size without decoding it).
 */
export function artifactThumbnailResponse(record: CanvasRecord, ifNoneMatch: string | undefined): ArtifactThumbnailResponse {
    if (artifactKindOf(record) !== 'image') return { status: 404, headers: {} };
    if (Math.floor(record.content.length * 3 / 4) > MAX_THUMBNAIL_BYTES) return { status: 413, headers: {} };
    const etag = `"r${record.revision}"`;
    const cacheHeaders = { ETag: etag, 'Cache-Control': 'private, no-cache' };
    if (ifNoneMatch === etag) return { status: 304, headers: cacheHeaders };
    const raw = artifactRawResponse(record, false);
    if (!raw) return { status: 404, headers: {} };
    return { status: 200, body: raw.body, headers: { ...raw.headers, ...cacheHeaders } };
}
