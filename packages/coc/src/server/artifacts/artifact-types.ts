/**
 * Artifacts are the outputs a chat produces: documents, code, SVG images,
 * Excalidraw drawings, HTML pages and raster images. They are static files:
 * HTML may run its own scripts, but only in a sandbox with no network or CoC
 * access. Anything that runs CoC-connected code or a live query (extension
 * runtimes, Kusto) stays a Canvas.
 *
 * Artifacts share the canvas record machinery (revisions, versions, comments,
 * the per-record write lock) and are stored under
 * `<dataDir>/repos/<workspaceId>/artifacts/`. This module only maps a stored
 * record to the artifact shape the `/artifacts` API returns.
 */

import { isArtifactCanvasType, type CanvasDescriptor, type CanvasRecord } from '../canvas/canvas-store';

export type ArtifactKind = 'markdown' | 'code' | 'svg' | 'excalidraw' | 'html' | 'image';

export type ArtifactDescriptor = Omit<CanvasDescriptor, 'type'> & { kind: ArtifactKind };
export type ArtifactRecord = ArtifactDescriptor & { content: string };

/** The artifact kind of a stored record, or null when the record is a Canvas. */
export function artifactKindOf(descriptor: Pick<CanvasDescriptor, 'type' | 'language'>): ArtifactKind | null {
    if (!isArtifactCanvasType(descriptor.type)) return null;
    if (descriptor.type === 'code') return descriptor.language === 'svg' ? 'svg' : 'code';
    return descriptor.type as ArtifactKind;
}

export function toArtifactDescriptor(descriptor: CanvasDescriptor): ArtifactDescriptor | null {
    const kind = artifactKindOf(descriptor);
    if (!kind) return null;
    const { type: _type, ...rest } = descriptor;
    return { ...rest, kind };
}

export function toArtifactRecord(record: CanvasRecord): ArtifactRecord | null {
    const descriptor = toArtifactDescriptor(record);
    return descriptor ? { ...descriptor, content: record.content } as ArtifactRecord : null;
}
