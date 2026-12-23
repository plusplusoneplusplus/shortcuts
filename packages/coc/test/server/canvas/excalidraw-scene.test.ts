/**
 * Tests for the server-side Excalidraw scene normalizer used on the canvas
 * write path. This module is intentionally pure and dependency-free (it does
 * NOT import `@excalidraw/excalidraw`, which cannot load in Node ≥ 24), so it
 * runs in a plain Node test environment without the `@excalidraw` mock.
 */

import { describe, it, expect } from 'vitest';
import {
    normaliseSceneElements,
    normaliseExcalidrawScene,
} from '../../../src/server/canvas/excalidraw-scene';

describe('normaliseSceneElements', () => {
    it('returns an empty array for empty / invalid input', () => {
        expect(normaliseSceneElements([])).toEqual([]);
        expect(normaliseSceneElements(null as any)).toEqual([]);
        expect(normaliseSceneElements(undefined as any)).toEqual([]);
    });
});

describe('normaliseExcalidrawScene', () => {
    it('parses a JSON string scene and normalizes elements + appState on the way out', () => {
        const raw = JSON.stringify({
            type: 'excalidraw',
            elements: [{ id: 'box', type: 'rectangle', x: 0, y: 0, width: 10, height: 10 }],
            appState: { viewBackgroundColor: '#fafafa' },
        });
        const result = normaliseExcalidrawScene(raw);
        expect(result.ok).toBe(true);
        if (!result.ok) return;

        const parsed = JSON.parse(result.content);
        expect(parsed.type).toBe('excalidraw');
        expect(parsed.appState.viewBackgroundColor).toBe('#fafafa');
        expect(parsed.elements).toHaveLength(1);
        expect(parsed.elements[0].isDeleted).toBe(false);
        expect(typeof parsed.elements[0].versionNonce).toBe('number');
    });
});
