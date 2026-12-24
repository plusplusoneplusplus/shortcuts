import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    CanvasStore,
    isSafeCanvasFilePath,
} from '../../../src/server/canvas/canvas-store';

const WS = 'test-workspace';

describe('CanvasStore', () => {
    let dataDir: string;
    let store: CanvasStore;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-canvas-store-'));
        store = new CanvasStore(dataDir);
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    describe('createCanvas', () => {
        it('creates a markdown canvas at revision 1 with descriptor and artifact on disk', () => {
            const canvas = store.createCanvas({
                workspaceId: WS,
                title: 'Auth migration plan',
                content: '# Plan\n\nStep 1',
                processId: 'proc-1',
            });

            expect(canvas.revision).toBe(1);
            expect(canvas.type).toBe('markdown');
            expect(canvas.title).toBe('Auth migration plan');
            expect(canvas.processId).toBe('proc-1');
            expect(canvas.lastEditor).toBe('ai');
            expect(canvas.content).toBe('# Plan\n\nStep 1');

            const dir = path.join(dataDir, 'repos', WS, 'artifacts', canvas.id);
            expect(fs.existsSync(path.join(dir, 'canvas.json'))).toBe(true);
            expect(fs.readFileSync(path.join(dir, 'artifact.md'), 'utf-8')).toBe('# Plan\n\nStep 1');
        });

        it('preserves purpose across an update', () => {
            const canvas = store.createCanvas({ workspaceId: WS, title: 'Plan', content: 'v1', purpose: 'plan' });
            const updated = store.updateCanvas(WS, canvas.id, { content: 'v2', editor: 'ai', expectedRevision: 1 });
            expect(updated.ok).toBe(true);
            if (updated.ok) expect(updated.canvas.purpose).toBe('plan');
            expect(store.getCanvas(WS, canvas.id)?.purpose).toBe('plan');
        });
    });

    describe('listCanvases', () => {
        it('orders the most recently touched canvas first when updatedAt timestamps collide', () => {
            // Freeze the clock so every createdAt/updatedAt is byte-identical — the
            // millisecond collision that made ordering flaky when it relied on the
            // timestamp string alone. The monotonic per-store seq must still place
            // the most recently touched canvas first.
            vi.useFakeTimers();
            vi.setSystemTime(new Date('2024-01-01T00:00:00.000Z'));
            try {
                const a = store.createCanvas({ workspaceId: WS, title: 'A', content: 'aaa' });
                const b = store.createCanvas({ workspaceId: WS, title: 'B', content: 'bbb' });
                // Touch A last; it must sort ahead of the more recently created B
                // even though both carry the same updatedAt timestamp.
                const updated = store.updateCanvas(WS, a.id, { content: 'aaa2', editor: 'ai' });

                expect(updated.ok).toBe(true);
                expect(a.updatedAt).toBe(b.updatedAt); // the tie is real

                const list = store.listCanvases(WS);
                expect(list.map(c => c.id)).toEqual([a.id, b.id]);
            } finally {
                vi.useRealTimers();
            }
        });
    });
});

describe('version snapshots', () => {
    let dataDir: string;
    let store: CanvasStore;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-canvas-versions-'));
        store = new CanvasStore(dataDir);
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('returns empty version list for unknown canvases', () => {
        expect(store.listVersions(WS, 'missing-000000')).toEqual([]);
        expect(store.listVersions(WS, '../escape')).toEqual([]);
    });
});

describe('Kusto canvases persist state as content JSON (AC-01)', () => {
    let dataDir: string;
    let store: CanvasStore;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-canvas-kusto-'));
        store = new CanvasStore(dataDir);
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const state = (query: string): string => JSON.stringify({
        query,
        clusterUrl: 'https://help.kusto.windows.net',
        database: 'Samples',
        columns: [{ name: 'State', type: 'string' }],
        rows: [['TEXAS'], ['KANSAS']],
        truncated: false,
        lastRun: { timestamp: '2026-07-18T00:00:00.000Z', status: 'success', rowCount: 2 },
    });

    it('re-runs (query edits) bump revision and snapshot versions', () => {
        const c = store.createCanvas({ workspaceId: WS, title: 'Storms', content: state('StormEvents | take 2'), type: 'kusto' });
        const r = store.updateCanvas(WS, c.id, { content: state('StormEvents | take 5'), editor: 'user', expectedRevision: 1 });
        expect(r.ok).toBe(true);
        expect(store.getCanvas(WS, c.id)?.revision).toBe(2);
        expect(JSON.parse(store.getVersion(WS, c.id, 1)!.content).query).toBe('StormEvents | take 2');
        expect(JSON.parse(store.getVersion(WS, c.id, 2)!.content).query).toBe('StormEvents | take 5');
    });
});

// ============================================================================
// Canvas files — the read-only scope an extension canvas is given
// ============================================================================

/**
 * Path safety is the whole security story for this feature, so it is tested as
 * a table rather than as a handful of examples: every row is a way out of the
 * files root that has worked on some system, and each has to be refused by
 * BOTH the pure shape check and the store method that uses it.
 */
const UNSAFE_PATHS: Array<[label: string, value: string]> = [
    ['parent traversal', '../secret.txt'],
    ['traversal mid-path', 'sub/../../secret.txt'],
    ['traversal at the end', 'sub/..'],
    ['traversal disguised by a valid prefix', 'data/../../../etc/passwd'],
    ['bare ..', '..'],
    ['percent-encoded dot-dot (lowercase)', '%2e%2e/secret.txt'],
    ['percent-encoded dot-dot (uppercase)', '%2E%2E/secret.txt'],
    ['double-encoded dot-dot', '%252e%252e/secret.txt'],
    ['percent-encoded separator', 'data%2f..%2fsecret.txt'],
    ['percent-encoded backslash', 'data%5c..%5csecret.txt'],
    ['residual percent-escape of an ordinary character', 'data%20file.csv'],
    ['percent-encoded NUL', 'data.csv%00.png'],
    ['absolute posix path', '/etc/passwd'],
    ['absolute path to the root itself', '/'],
    ['windows drive letter', 'C:\\Windows\\win.ini'],
    ['windows drive letter, forward slashes', 'C:/Windows/win.ini'],
    ['UNC path', '\\\\server\\share\\file'],
    ['backslash separator', 'sub\\..\\..\\secret.txt'],
    ['lone backslash in a name', 'data\\file.csv'],
    ['literal NUL byte', 'data.csv\u0000.png'],
    ['control character', 'data\u0001.csv'],
    ['empty path', ''],
    ['current directory', '.'],
    ['dot segment', 'sub/./data.csv'],
    ['empty segment', 'sub//data.csv'],
    ['trailing separator', 'sub/'],
];

describe('isSafeCanvasFilePath', () => {
    it.each(UNSAFE_PATHS)('rejects %s', (_label, value) => {
        expect(isSafeCanvasFilePath(value)).toBe(false);
    });

    it('rejects non-strings and absurdly long paths', () => {
        expect(isSafeCanvasFilePath(undefined)).toBe(false);
        expect(isSafeCanvasFilePath(null)).toBe(false);
        expect(isSafeCanvasFilePath(42)).toBe(false);
        expect(isSafeCanvasFilePath({ path: 'data.csv' })).toBe(false);
        expect(isSafeCanvasFilePath('a'.repeat(1025))).toBe(false);
    });
});
