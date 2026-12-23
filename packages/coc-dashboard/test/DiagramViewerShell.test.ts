/**
 * Tests for DiagramViewerShell — URL parsing and component structure.
 */

import { describe, it, expect } from 'vitest';
import { parseDiagramViewerRoute } from '../src/react/features/diagrams/DiagramViewerShell';

// ── parseDiagramViewerRoute ────────────────────────────────────────────────────

describe('parseDiagramViewerRoute', () => {
    it.each(['/diagram/%ZZ/canvas', '/diagram/ws/100%'])('rejects %s and accepts the next valid route', path => {
        expect(parseDiagramViewerRoute(path)).toBeNull();
        expect(parseDiagramViewerRoute('/diagram/ws/100%25')?.canvasId).toBe('100%');
    });
    it('parses a valid /diagram/<wsId>/<canvasId> route', () => {
        const result = parseDiagramViewerRoute('/diagram/ws-abc123/architecture');
        expect(result).toEqual({
            workspaceId: 'ws-abc123',
            canvasId: 'architecture',
        });
    });

    it('decodes URL-encoded components', () => {
        const result = parseDiagramViewerRoute('/diagram/ws%2Dabc/my%2Dcanvas');
        expect(result).toEqual({
            workspaceId: 'ws-abc',
            canvasId: 'my-canvas',
        });
    });

    it('returns null for root path', () => {
        expect(parseDiagramViewerRoute('/')).toBeNull();
    });

    it('returns null for missing canvasId segment', () => {
        expect(parseDiagramViewerRoute('/diagram/ws-abc')).toBeNull();
    });

    it('returns null for bare /diagram/ with no segments', () => {
        expect(parseDiagramViewerRoute('/diagram/')).toBeNull();
    });

    it('returns null for unrelated path', () => {
        expect(parseDiagramViewerRoute('/api/workspaces')).toBeNull();
    });

    // Filename addressing was dropped in the canvas cutover — canvas IDs are
    // single-segment slugs, so a nested filename-style path no longer matches.
    it('returns null for a nested filename-style path', () => {
        expect(parseDiagramViewerRoute('/diagram/ws-123/subdir/file.excalidraw')).toBeNull();
    });

    it('parses a slug canvasId', () => {
        const result = parseDiagramViewerRoute('/diagram/ws-x/my-diagram');
        expect(result).toEqual({
            workspaceId: 'ws-x',
            canvasId: 'my-diagram',
        });
    });
});
