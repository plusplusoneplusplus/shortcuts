/**
 * The canvases and artifacts this page has already loaded, so reopening one
 * (another tab, the Artifacts page, a chat embed) paints at once from memory
 * while the server copy is re-read in the background. Over a Dev Tunnel or a
 * remote server that re-read is a full round trip plus the whole content.
 *
 * Small and in-memory only: the most recently used entries are kept, and a
 * record whose content is too large to be worth holding is not kept at all.
 */

// Types only from canvasRecords: test setup imports this module, and must not load the RPC client with it.
import { parseDocumentId } from '@plusplusoneplusplus/coc-api';
import type { CanvasDoc } from './canvasRecords';

export const CANVAS_CACHE_MAX_ENTRIES = 30;
/** Content length (characters) past which a record is not cached; base64 images reach this first. */
export const CANVAS_CACHE_MAX_CONTENT = 4 * 1024 * 1024;

const entries = new Map<string, CanvasDoc>();

function keyOf(workspaceId: string, canvasId: string): string {
    return `${workspaceId}\u0000${canvasId}`;
}

/** The last copy of a record this page loaded or saved, or null. */
export function readCachedCanvas(workspaceId: string, canvasId: string): CanvasDoc | null {
    const key = keyOf(workspaceId, canvasId);
    const hit = entries.get(key);
    if (!hit) return null;
    // Re-insert so the entry counts as most recently used.
    entries.delete(key);
    entries.set(key, hit);
    return hit;
}

/** Remember a record as the server last returned or accepted it. */
export function rememberCanvas(workspaceId: string, canvas: CanvasDoc): void {
    const key = keyOf(workspaceId, parseDocumentId(canvas.path)?.artifactId ?? canvas.path);
    entries.delete(key);
    if (typeof canvas.content !== 'string' || canvas.content.length > CANVAS_CACHE_MAX_CONTENT) return;
    entries.set(key, canvas);
    while (entries.size > CANVAS_CACHE_MAX_ENTRIES) {
        entries.delete(entries.keys().next().value!);
    }
}

/** Drop a record, e.g. once the server says it is gone. */
export function forgetCanvas(workspaceId: string, canvasId: string): void {
    entries.delete(keyOf(workspaceId, canvasId));
}

/** Tests only. */
export function clearCanvasCache(): void {
    entries.clear();
}
