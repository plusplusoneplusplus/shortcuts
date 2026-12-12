/**
 * Version listing reads only the head of each snapshot, so history for a
 * large record (base64 images, long documents) costs the same as for a small one.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CanvasStore } from '../../../src/server/canvas/canvas-store';
import { readVersionMeta } from '../../../src/server/canvas/canvas-record-repository';

const WS = 'test-workspace';

describe('version metadata', () => {
    let dataDir: string;
    let store: CanvasStore;
    const versionFile = (canvasId: string, revision: number) =>
        path.join(dataDir, 'repos', WS, 'artifacts', canvasId, 'versions', `${revision}.json`);

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-canvas-meta-'));
        store = new CanvasStore(dataDir);
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('lists titles, editors and timestamps of every revision, newest first', () => {
        const canvas = store.createCanvas({ workspaceId: WS, title: 'Plan "v1"', type: 'markdown', content: 'one' });
        store.updateCanvas(WS, canvas.id, { content: 'two', title: 'Plan\n"content": tricky', editor: 'user' });

        const versions = store.listVersions(WS, canvas.id);

        expect(versions.map(v => [v.revision, v.title, v.editor])).toEqual([
            [2, 'Plan\n"content": tricky', 'user'],
            [1, 'Plan "v1"', 'ai'],
        ]);
        expect(versions[0].updatedAt).toEqual(expect.any(String));
        expect(versions[0]).not.toHaveProperty('content');
    });

    it('reads the metadata of a large snapshot without reading its content', () => {
        const content = 'x'.repeat(2 * 1024 * 1024);
        const canvas = store.createCanvas({ workspaceId: WS, title: 'Big', type: 'markdown', content });
        // Cut the file right after the content key: a full parse would throw.
        const file = versionFile(canvas.id, 1);
        const raw = fs.readFileSync(file, 'utf-8');
        fs.writeFileSync(file, raw.slice(0, raw.indexOf('"content":') + 20));

        expect(readVersionMeta(file)).toMatchObject({ revision: 1, title: 'Big', editor: 'ai' });
    });

    it('falls back to a full parse for a snapshot in another layout', () => {
        const file = path.join(dataDir, 'compact.json');
        fs.writeFileSync(file, JSON.stringify({ content: 'body', revision: 3, title: 'Compact', editor: 'ai', updatedAt: '2026-01-01T00:00:00.000Z' }));

        expect(readVersionMeta(file)).toMatchObject({ revision: 3, title: 'Compact', updatedAt: '2026-01-01T00:00:00.000Z' });
    });
});
