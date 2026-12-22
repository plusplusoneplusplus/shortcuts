import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    CanvasStore,
    MAX_CANVAS_VERSIONS,
    MAX_IMAGE_VERSIONS,
    generateCanvasId,
    isValidCanvasId,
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

        it('derives a slug id from the title', () => {
            const canvas = store.createCanvas({ workspaceId: WS, title: 'Hello World!', content: 'x' });
            expect(canvas.id).toMatch(/^hello-world-[0-9a-f]{6}$/);
        });

        it('creates code canvases with a normalized language', () => {
            const canvas = store.createCanvas({
                workspaceId: WS,
                title: 'Parser',
                content: 'def parse(): pass',
                type: 'code',
                language: ' Python ',
            });
            expect(canvas.type).toBe('code');
            expect(canvas.language).toBe('python');

            const reloaded = store.getCanvas(WS, canvas.id);
            expect(reloaded?.type).toBe('code');
            expect(reloaded?.language).toBe('python');
        });

        it('drops unusable language hints and ignores language for markdown', () => {
            const code = store.createCanvas({ workspaceId: WS, title: 'X', content: 'x', type: 'code', language: 'not a language!!' });
            expect(code.language).toBeUndefined();

            const md = store.createCanvas({ workspaceId: WS, title: 'Y', content: 'y', language: 'python' });
            expect(md.type).toBe('markdown');
            expect(md.language).toBeUndefined();
        });

        it('persists a trimmed purpose and survives a reload', () => {
            const canvas = store.createCanvas({
                workspaceId: WS,
                title: 'Plan',
                content: '# Plan',
                purpose: '  plan  ',
            });
            expect(canvas.purpose).toBe('plan');

            const reloaded = store.getCanvas(WS, canvas.id);
            expect(reloaded?.purpose).toBe('plan');

            // Descriptor on disk carries the purpose (survives server restart).
            const descriptorPath = path.join(dataDir, 'repos', WS, 'artifacts', canvas.id, 'canvas.json');
            const descriptor = JSON.parse(fs.readFileSync(descriptorPath, 'utf-8'));
            expect(descriptor.purpose).toBe('plan');
        });

        it('omits purpose when missing or blank', () => {
            const none = store.createCanvas({ workspaceId: WS, title: 'A', content: 'a' });
            expect(none.purpose).toBeUndefined();

            const blank = store.createCanvas({ workspaceId: WS, title: 'B', content: 'b', purpose: '   ' });
            expect(blank.purpose).toBeUndefined();
        });

        it('preserves purpose across an update', () => {
            const canvas = store.createCanvas({ workspaceId: WS, title: 'Plan', content: 'v1', purpose: 'plan' });
            const updated = store.updateCanvas(WS, canvas.id, { content: 'v2', editor: 'ai', expectedRevision: 1 });
            expect(updated.ok).toBe(true);
            if (updated.ok) expect(updated.canvas.purpose).toBe('plan');
            expect(store.getCanvas(WS, canvas.id)?.purpose).toBe('plan');
        });
    });

    describe('getCanvas', () => {
        it('round-trips a created canvas', () => {
            const created = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'body' });
            const loaded = store.getCanvas(WS, created.id);
            expect(loaded).toEqual(created);
        });

        it('returns null for missing or invalid ids', () => {
            expect(store.getCanvas(WS, 'nope-000000')).toBeNull();
            expect(store.getCanvas(WS, '../escape')).toBeNull();
            expect(store.getCanvas(WS, '')).toBeNull();
        });
    });

    describe('listCanvases', () => {
        it('lists descriptors without content, newest first', () => {
            const a = store.createCanvas({ workspaceId: WS, title: 'A', content: 'aaa' });
            const b = store.createCanvas({ workspaceId: WS, title: 'B', content: 'bbb' });
            // Make B strictly newer
            store.updateCanvas(WS, b.id, { content: 'bbb2', editor: 'ai' });

            const list = store.listCanvases(WS);
            expect(list.map(c => c.id)).toContain(a.id);
            expect(list[0].id).toBe(b.id);
            expect((list[0] as Record<string, unknown>).content).toBeUndefined();
        });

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

        it('filters by processId', () => {
            store.createCanvas({ workspaceId: WS, title: 'A', content: 'a', processId: 'p1' });
            const b = store.createCanvas({ workspaceId: WS, title: 'B', content: 'b', processId: 'p2' });

            const list = store.listCanvases(WS, { processId: 'p2' });
            expect(list).toHaveLength(1);
            expect(list[0].id).toBe(b.id);
        });

        it('returns empty list for a workspace with no canvases', () => {
            expect(store.listCanvases('other-ws')).toEqual([]);
        });
    });

    describe('updateCanvas', () => {
        it('replaces full content and bumps the revision', () => {
            const c = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'old' });
            const result = store.updateCanvas(WS, c.id, { content: 'new', editor: 'user', expectedRevision: 1 });

            expect(result.ok).toBe(true);
            if (result.ok) {
                expect(result.canvas.content).toBe('new');
                expect(result.canvas.revision).toBe(2);
                expect(result.canvas.lastEditor).toBe('user');
            }
        });

        it('applies targeted edits in order', () => {
            const c = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'one two three' });
            const result = store.updateCanvas(WS, c.id, {
                edits: [
                    { oldText: 'two', newText: '2' },
                    { oldText: 'one 2', newText: '1 2' },
                ],
                editor: 'ai',
            });
            expect(result.ok).toBe(true);
            if (result.ok) expect(result.canvas.content).toBe('1 2 three');
        });

        it('returns a revision conflict when expectedRevision is stale', () => {
            const c = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'v1' });
            store.updateCanvas(WS, c.id, { content: 'v2', editor: 'user' });

            const result = store.updateCanvas(WS, c.id, { content: 'v3', editor: 'ai', expectedRevision: 1 });
            expect(result).toEqual({ ok: false, reason: 'revision-conflict', currentRevision: 2 });
            expect(store.getCanvas(WS, c.id)!.content).toBe('v2');
        });

        it('rejects an edit whose oldText is missing', () => {
            const c = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'abc' });
            const result = store.updateCanvas(WS, c.id, { edits: [{ oldText: 'zzz', newText: 'y' }], editor: 'ai' });
            expect(result.ok).toBe(false);
            if (!result.ok && result.reason === 'edit-mismatch') {
                expect(result.error).toContain('not found');
            } else {
                expect.unreachable('expected edit-mismatch');
            }
        });

        it('rejects an edit whose oldText is ambiguous', () => {
            const c = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'dup dup' });
            const result = store.updateCanvas(WS, c.id, { edits: [{ oldText: 'dup', newText: 'x' }], editor: 'ai' });
            expect(result.ok).toBe(false);
            if (!result.ok && result.reason === 'edit-mismatch') {
                expect(result.error).toContain('more than once');
            } else {
                expect.unreachable('expected edit-mismatch');
            }
        });

        it('updates the title alone', () => {
            const c = store.createCanvas({ workspaceId: WS, title: 'Old title', content: 'body' });
            const result = store.updateCanvas(WS, c.id, { title: 'New title', editor: 'user' });
            expect(result.ok).toBe(true);
            if (result.ok) {
                expect(result.canvas.title).toBe('New title');
                expect(result.canvas.content).toBe('body');
                expect(result.canvas.revision).toBe(2);
            }
        });

        it('returns not-found for a missing canvas', () => {
            const result = store.updateCanvas(WS, 'missing-000000', { content: 'x', editor: 'ai' });
            expect(result).toEqual({ ok: false, reason: 'not-found' });
        });

        it('rejects an update with no changes', () => {
            const c = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'body' });
            const result = store.updateCanvas(WS, c.id, { editor: 'user' });
            expect(result.ok).toBe(false);
        });
    });
});

describe('listArtifactsAsync', () => {
    let dataDir: string;
    let store: CanvasStore;
    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-async-list-'));
        store = new CanvasStore(dataDir);
    });
    afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

    it('lists the same artifacts as listArtifacts', async () => {
        store.createCanvas({ workspaceId: 'ws', title: 'Plan', content: '# Plan', processId: 'p1' });
        store.createCanvas({ workspaceId: 'ws', title: 'Mock', content: '<p>hi</p>', type: 'html', processId: 'p2' });
        store.createCanvas({ workspaceId: 'other', title: 'Elsewhere', content: 'x', processId: 'p1' });
        expect(await store.listArtifactsAsync('ws')).toEqual(store.listArtifacts('ws'));
        expect(await store.listArtifactsAsync('ws', { processId: 'p2' })).toEqual(store.listArtifacts('ws', { processId: 'p2' }));
        expect((await store.listArtifactsAsync('ws')).map(d => d.title).sort()).toEqual(['Mock', 'Plan']);
        expect(await store.listArtifactsAsync('missing')).toEqual([]);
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

    it('snapshots every revision and lists them newest first', () => {
        const c = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'v1' });
        store.updateCanvas(WS, c.id, { content: 'v2', editor: 'user' });
        store.updateCanvas(WS, c.id, { content: 'v3', editor: 'ai' });

        const versions = store.listVersions(WS, c.id);
        expect(versions.map(v => v.revision)).toEqual([3, 2, 1]);
        expect(versions[0].editor).toBe('ai');
        expect((versions[0] as Record<string, unknown>).content).toBeUndefined();
    });

    it('returns full historical content via getVersion', () => {
        const c = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'v1' });
        store.updateCanvas(WS, c.id, { content: 'v2', editor: 'user' });

        expect(store.getVersion(WS, c.id, 1)?.content).toBe('v1');
        expect(store.getVersion(WS, c.id, 2)?.content).toBe('v2');
        expect(store.getVersion(WS, c.id, 99)).toBeNull();
        expect(store.getVersion(WS, c.id, 0)).toBeNull();
    });

    it('prunes snapshots beyond the retention cap', () => {
        const c = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'v1' });
        for (let i = 2; i <= MAX_CANVAS_VERSIONS + 3; i++) {
            store.updateCanvas(WS, c.id, { content: `v${i}`, editor: 'ai' });
        }

        const versions = store.listVersions(WS, c.id);
        expect(versions).toHaveLength(MAX_CANVAS_VERSIONS);
        expect(versions[0].revision).toBe(MAX_CANVAS_VERSIONS + 3);
        expect(store.getVersion(WS, c.id, 1)).toBeNull();
        expect(store.getVersion(WS, c.id, 3)).toBeNull();
        expect(store.getVersion(WS, c.id, 4)).not.toBeNull();
    });

    it('keeps fewer snapshots of image artifacts', () => {
        const c = store.createCanvas({ workspaceId: WS, title: 'Shot', type: 'image', mimeType: 'image/png', content: 'AA==' });
        expect(c).toMatchObject({ type: 'image', mimeType: 'image/png' });
        for (let i = 2; i <= MAX_IMAGE_VERSIONS + 2; i++) {
            store.updateCanvas(WS, c.id, { content: Buffer.from([i]).toString('base64'), editor: 'ai' });
        }
        const versions = store.listVersions(WS, c.id);
        expect(MAX_IMAGE_VERSIONS).toBeLessThan(MAX_CANVAS_VERSIONS);
        expect(versions).toHaveLength(MAX_IMAGE_VERSIONS);
        expect(versions[0].revision).toBe(MAX_IMAGE_VERSIONS + 2);
        expect(store.getCanvas(WS, c.id)?.mimeType).toBe('image/png');
    });

    it('returns empty version list for unknown canvases', () => {
        expect(store.listVersions(WS, 'missing-000000')).toEqual([]);
        expect(store.listVersions(WS, '../escape')).toEqual([]);
    });
});

describe('comments', () => {
    let dataDir: string;
    let store: CanvasStore;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-canvas-comments-'));
        store = new CanvasStore(dataDir);
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const comment = (id: string, status: 'open' | 'sent' | 'resolved' = 'open') => ({
        id, selectedText: 'alpha', comment: 'rename this', status,
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    });

    it('writes and reads comments on a record', () => {
        const c = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'alpha beta' });
        expect(store.readComments(WS, c.id)).toEqual([]);

        const stored = [comment('11111111-1111-4111-8111-111111111111'), comment('22222222-2222-4222-8222-222222222222', 'sent')];
        expect(store.updateComments(WS, c.id, () => stored)).toBe(true);
        expect(store.readComments(WS, c.id)).toEqual(stored);
    });

    it('refuses comments on unknown canvases', () => {
        expect(store.readComments(WS, 'missing-000000')).toBeNull();
        expect(store.updateComments(WS, 'missing-000000', () => [comment('11111111-1111-4111-8111-111111111111')])).toBe(false);
        expect(store.readComments(WS, '../escape')).toBeNull();
    });

    it('reads comments written before the shared comment model in the shared shape', () => {
        const c = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'text' });
        const file = path.join(dataDir, 'repos', WS, 'artifacts', c.id, 'comments.json');
        fs.writeFileSync(file, JSON.stringify([
            { id: 'abcdef012345', anchorText: 'text', body: 'fix', status: 'sent', createdAt: 'a', updatedAt: 'b' },
        ]));

        const [first] = store.readComments(WS, c.id)!;
        expect(first).toEqual({
            id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/),
            selectedText: 'text', comment: 'fix', status: 'sent', createdAt: 'a', updatedAt: 'b',
        });
        // The converted id is stable across reads, so the comment can be addressed before it is rewritten.
        expect(store.readComments(WS, c.id)![0].id).toBe(first.id);
    });
});

describe('excalidraw canvases inherit canvas features (AC-06)', () => {
    let dataDir: string;
    let store: CanvasStore;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-canvas-excalidraw-'));
        store = new CanvasStore(dataDir);
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const scene = (boxId: string): string => JSON.stringify({
        type: 'excalidraw',
        elements: [{ id: boxId, type: 'rectangle', x: 0, y: 0, width: 100, height: 40 }],
        appState: { viewBackgroundColor: '#ffffff' },
    });

    it('writes a versions/<rev>.json snapshot on a second write', () => {
        const c = store.createCanvas({ workspaceId: WS, title: 'Arch', content: scene('box1'), type: 'excalidraw' });
        const result = store.updateCanvas(WS, c.id, { content: scene('box2'), editor: 'ai', expectedRevision: 1 });
        expect(result.ok).toBe(true);

        // The second write must drop a per-revision snapshot on disk, not just bump revision.
        const versionsDir = path.join(dataDir, 'repos', WS, 'artifacts', c.id, 'versions');
        expect(fs.existsSync(path.join(versionsDir, '1.json'))).toBe(true);
        expect(fs.existsSync(path.join(versionsDir, '2.json'))).toBe(true);

        const v2 = JSON.parse(fs.readFileSync(path.join(versionsDir, '2.json'), 'utf-8'));
        expect(JSON.parse(v2.content).elements[0].id).toBe('box2');
        expect(store.listVersions(WS, c.id).map(v => v.revision)).toEqual([2, 1]);
        expect(store.getVersion(WS, c.id, 1)?.content).toBe(scene('box1'));
    });

    it('returns a revision conflict on a stale expectedRevision', () => {
        const c = store.createCanvas({ workspaceId: WS, title: 'Arch', content: scene('box1'), type: 'excalidraw' });
        store.updateCanvas(WS, c.id, { content: scene('box2'), editor: 'ai' }); // -> revision 2

        const stale = store.updateCanvas(WS, c.id, { content: scene('box3'), editor: 'ai', expectedRevision: 1 });
        expect(stale).toEqual({ ok: false, reason: 'revision-conflict', currentRevision: 2 });
        // Content unchanged by the rejected write.
        expect(JSON.parse(store.getCanvas(WS, c.id)!.content).elements[0].id).toBe('box2');
    });

    it('supports anchored comments on an excalidraw canvas', () => {
        const c = store.createCanvas({ workspaceId: WS, title: 'Arch', content: scene('box1'), type: 'excalidraw' });
        const comment = {
            id: '11111111-1111-4111-8111-111111111111', selectedText: 'box1', comment: 'rename this box', status: 'open' as const,
            createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
        };

        expect(store.updateComments(WS, c.id, () => [comment])).toBe(true);
        expect(store.readComments(WS, c.id)).toEqual([comment]);
    });

    it('lists an excalidraw canvas filtered by processId', () => {
        const diagram = store.createCanvas({ workspaceId: WS, title: 'Arch', content: scene('box1'), type: 'excalidraw', processId: 'p-diagram' });
        store.createCanvas({ workspaceId: WS, title: 'Notes', content: '# notes', processId: 'p-other' });

        const list = store.listCanvases(WS, { processId: 'p-diagram' });
        expect(list).toHaveLength(1);
        expect(list[0].id).toBe(diagram.id);
        expect(list[0].type).toBe('excalidraw');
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

    it('creates a Kusto canvas of type "kusto"', () => {
        const c = store.createCanvas({ workspaceId: WS, title: 'Storms', content: state('StormEvents | take 2'), type: 'kusto' });
        expect(c.type).toBe('kusto');
        expect(JSON.parse(c.content).query).toBe('StormEvents | take 2');
    });

    it('survives a reload (fresh store instance) with state intact', () => {
        const c = store.createCanvas({ workspaceId: WS, title: 'Storms', content: state('StormEvents | take 2'), type: 'kusto' });
        const reloaded = new CanvasStore(dataDir).getCanvas(WS, c.id);
        expect(reloaded?.type).toBe('kusto');
        expect(JSON.parse(reloaded!.content).database).toBe('Samples');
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

describe('canvas id helpers', () => {
    it('generateCanvasId produces valid filesystem-safe ids', () => {
        expect(isValidCanvasId(generateCanvasId('Hello World'))).toBe(true);
        expect(isValidCanvasId(generateCanvasId('!!!'))).toBe(true);
        expect(generateCanvasId('!!!')).toMatch(/^canvas-[0-9a-f]{6}$/);
    });

    it('isValidCanvasId rejects traversal and separators', () => {
        expect(isValidCanvasId('../x')).toBe(false);
        expect(isValidCanvasId('a/b')).toBe(false);
        expect(isValidCanvasId('a\\b')).toBe(false);
        expect(isValidCanvasId('UPPER')).toBe(false);
        expect(isValidCanvasId('ok-id-123')).toBe(true);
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

const SAFE_PATHS = [
    'data.csv',
    'raw/january.json',
    'a/b/c/deep.txt',
    'name with spaces.csv',
    'UPPER.CSV',
    'no-extension',
    'dots.in.the.name.json',
];

describe('isSafeCanvasFilePath', () => {
    it.each(UNSAFE_PATHS)('rejects %s', (_label, value) => {
        expect(isSafeCanvasFilePath(value)).toBe(false);
    });

    it.each(SAFE_PATHS)('accepts %s', (value) => {
        expect(isSafeCanvasFilePath(value)).toBe(true);
    });

    it('rejects non-strings and absurdly long paths', () => {
        expect(isSafeCanvasFilePath(undefined)).toBe(false);
        expect(isSafeCanvasFilePath(null)).toBe(false);
        expect(isSafeCanvasFilePath(42)).toBe(false);
        expect(isSafeCanvasFilePath({ path: 'data.csv' })).toBe(false);
        expect(isSafeCanvasFilePath('a'.repeat(1025))).toBe(false);
    });
});
