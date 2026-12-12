import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CanvasStore } from '../../../src/server/canvas/canvas-store';
import { artifactKindOf, toArtifactDescriptor } from '../../../src/server/artifacts/artifact-types';

const WS = 'ws';

describe('canvas and artifact storage split', () => {
    let dataDir: string;
    let store: CanvasStore;
    const root = (name: 'canvases' | 'artifacts') => path.join(dataDir, 'repos', WS, name);

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-artifact-split-'));
        store = new CanvasStore(dataDir);
    });
    afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    it('stores static types under artifacts/ and runtime types under canvases/', () => {
        const doc = store.createCanvas({ workspaceId: WS, title: 'Doc', content: '# hi' });
        const code = store.createCanvas({ workspaceId: WS, title: 'Code', type: 'code', language: 'ts', content: 'x' });
        const drawing = store.createCanvas({ workspaceId: WS, title: 'Draw', type: 'excalidraw', content: '{}' });
        const query = store.createCanvas({ workspaceId: WS, title: 'Query', type: 'kusto', content: '{}' });

        for (const record of [doc, code, drawing]) {
            expect(fs.existsSync(path.join(root('artifacts'), record.id, 'canvas.json'))).toBe(true);
            expect(fs.existsSync(path.join(root('canvases'), record.id))).toBe(false);
        }
        expect(fs.existsSync(path.join(root('canvases'), query.id, 'canvas.json'))).toBe(true);
        expect(fs.existsSync(path.join(root('artifacts'), query.id))).toBe(false);
        expect(store.getCanvas(WS, doc.id)?.content).toBe('# hi');
        expect(store.getCanvas(WS, query.id)?.type).toBe('kusto');
    });

    it('lists every record newest first, and only static ones as artifacts', () => {
        const doc = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'a', processId: 'p1' });
        const query = store.createCanvas({ workspaceId: WS, title: 'Query', type: 'kusto', content: '{}', processId: 'p1' });
        store.updateCanvas(WS, doc.id, { content: 'b', editor: 'user' });

        expect(store.listCanvases(WS).map(c => c.id)).toEqual([doc.id, query.id]);
        expect(store.listArtifacts(WS).map(c => c.id)).toEqual([doc.id]);
        expect(store.listArtifacts(WS, { processId: 'p2' })).toEqual([]);
    });

    it('refuses an id that already exists in the other root', () => {
        const doc = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'a' });
        expect(() => store.createCanvas({ id: doc.id, workspaceId: WS, title: 'Query', type: 'kusto', content: '{}' })).toThrow('already exists');
    });

    describe('records written before the split', () => {
        /** Write a record the way the store did before the split, then move it back under canvases/. */
        function legacyRecord(type: 'markdown' | 'kusto' = 'markdown') {
            const record = store.createCanvas({ workspaceId: WS, title: 'Old', type, content: 'v1', processId: 'p1' });
            store.updateCanvas(WS, record.id, { content: 'v2', editor: 'ai' });
            store.updateComments(WS, record.id, () => [{
                id: '00000000-0000-4000-8000-000000000001', selectedText: 'v2', comment: 'note', status: 'open',
                createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
            }]);
            if (type !== 'kusto') {
                fs.mkdirSync(root('canvases'), { recursive: true });
                fs.renameSync(path.join(root('artifacts'), record.id), path.join(root('canvases'), record.id));
            }
            return record;
        }

        it('moves a legacy static record into artifacts/ on first read, keeping history and comments', () => {
            const record = legacyRecord();
            const fresh = new CanvasStore(dataDir);

            expect(fresh.getCanvas(WS, record.id)).toMatchObject({ id: record.id, content: 'v2', revision: 2 });
            expect(fs.existsSync(path.join(root('canvases'), record.id))).toBe(false);
            expect(fs.existsSync(path.join(root('artifacts'), record.id, 'canvas.json'))).toBe(true);
            expect(fresh.listVersions(WS, record.id).map(v => v.revision)).toEqual([2, 1]);
            expect(fresh.readComments(WS, record.id)!.map(c => c.comment)).toEqual(['note']);

            const updated = fresh.updateCanvas(WS, record.id, { content: 'v3', expectedRevision: 2, editor: 'user' });
            expect(updated.ok).toBe(true);
            expect(fs.readFileSync(path.join(root('artifacts'), record.id, 'artifact.md'), 'utf8')).toBe('v3');
        });

        it('moves legacy static records when listing and leaves runtime records in place', () => {
            const doc = legacyRecord();
            const query = legacyRecord('kusto');
            const fresh = new CanvasStore(dataDir);

            expect(fresh.listCanvases(WS).map(c => c.id).sort()).toEqual([doc.id, query.id].sort());
            expect(fs.existsSync(path.join(root('artifacts'), doc.id))).toBe(true);
            expect(fs.existsSync(path.join(root('canvases'), query.id))).toBe(true);
            expect(fresh.listArtifacts(WS).map(c => c.id)).toEqual([doc.id]);
        });

        it('leaves a legacy record in place when an artifact already holds its id', () => {
            const record = legacyRecord();
            fs.mkdirSync(path.join(root('artifacts'), record.id), { recursive: true });
            fs.writeFileSync(path.join(root('artifacts'), record.id, 'canvas.json'), JSON.stringify({ ...record, title: 'Newer' }));

            const fresh = new CanvasStore(dataDir);
            expect(fresh.getCanvas(WS, record.id)?.title).toBe('Newer');
            expect(fs.existsSync(path.join(root('canvases'), record.id, 'canvas.json'))).toBe(true);
        });
    });
});

describe('artifact kinds', () => {
    it('maps static canvas types to artifact kinds and rejects runtime types', () => {
        expect(artifactKindOf({ type: 'markdown' })).toBe('markdown');
        expect(artifactKindOf({ type: 'excalidraw' })).toBe('excalidraw');
        expect(artifactKindOf({ type: 'code', language: 'python' })).toBe('code');
        expect(artifactKindOf({ type: 'code', language: 'svg' })).toBe('svg');
        expect(artifactKindOf({ type: 'kusto' })).toBeNull();
        expect(artifactKindOf({ type: 'copilot-extension' })).toBeNull();
    });

    it('replaces the stored type with the kind', () => {
        const descriptor = {
            id: 'a', workspaceId: 'ws', title: 'A', type: 'code' as const, language: 'svg',
            revision: 1, createdAt: 't', updatedAt: 't', lastEditor: 'ai' as const,
        };
        const { type: _type, ...rest } = descriptor;
        expect(toArtifactDescriptor(descriptor)).toStrictEqual({ ...rest, kind: 'svg' });
        expect(toArtifactDescriptor({ ...descriptor, type: 'kusto' })).toBeNull();
    });
});
