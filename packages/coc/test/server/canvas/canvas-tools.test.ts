import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { LLM_TOOL_REGISTRY } from '../../../src/server/llm-tools/llm-tool-registry';
import { createCanvasTools } from '../../../src/server/llm-tools/canvas-tools';
import { CanvasStore } from '../../../src/server/canvas/canvas-store';

const WS = 'tool-workspace';
const PROCESS_ID = 'proc-42';

describe('canvas LLM tools', () => {
    let dataDir: string;
    let store: CanvasStore;
    let emitProcessEvent: ReturnType<typeof vi.fn>;
    let processStore: ProcessStore;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-canvas-tools-'));
        store = new CanvasStore(dataDir);
        emitProcessEvent = vi.fn();
        processStore = { emitProcessEvent, getWorkspaces: async () => [], getProcess: async () => undefined } as unknown as ProcessStore;
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    function buildTools() {
        return createCanvasTools({
            dataDir,
            workspaceId: WS,
            processId: PROCESS_ID,
            processStore,
            canvasStore: store,
        });
    }

    it('registers artifact tools and the canvas reader independently of extensions', () => {
        const { write, read, readCanvas, saveFile } = buildTools();
        expect(write.name).toBe('write_artifact');
        expect(saveFile.name).toBe('save_artifact_file');
        expect(read.name).toBe('read_artifact');
        expect(readCanvas.name).toBe('read_canvas');
    });

    describe('artifacts and canvases stay apart', () => {
        it('refuses to write or read a Kusto canvas as an artifact', async () => {
            const canvas = store.createCanvas({ workspaceId: WS, title: 'Query', type: 'kusto', content: '{"q":1}', processId: PROCESS_ID });
            const { write, read } = buildTools();

            const written: any = await write.handler({ artifactId: canvas.id, expectedRevision: canvas.revision, title: 'Renamed' });
            expect(written.success).toBe(false);
            expect(written.error).toContain('kusto_query');
            expect(store.getCanvas(WS, canvas.id)?.title).toBe('Query');
            expect(emitProcessEvent).not.toHaveBeenCalled();

            const read1: any = await read.handler({ artifactId: canvas.id });
            expect(read1.success).toBe(false);
            expect(read1.error).toContain('read_canvas');
        });

        it('reads a Kusto canvas with read_canvas and points artifacts to read_artifact', async () => {
            const canvas = store.createCanvas({ workspaceId: WS, title: 'Query', type: 'kusto', content: '{"q":1}' });
            const { write, readCanvas } = buildTools();
            expect(await readCanvas.handler({ canvasId: canvas.id })).toMatchObject({
                success: true, canvasId: canvas.id, type: 'kusto', revision: 1, content: '{"q":1}',
            });

            const doc: any = await write.handler({ title: 'Doc', content: 'x' });
            const result: any = await readCanvas.handler({ canvasId: doc.artifactId });
            expect(result.success).toBe(false);
            expect(result.error).toContain('read_artifact');
            expect((await readCanvas.handler({ artifactId: 'missing-000000' }) as any).success).toBe(false);
        });
    });

    describe('write_artifact — create', () => {
        it('creates a canvas linked to the process and emits an SSE event', async () => {
            const { write } = buildTools();
            const result = await write.handler({ title: 'Spec', content: '# Spec' }) as any;

            expect(result.success).toBe(true);
            expect(result.created).toBe(true);
            expect(result.revision).toBe(1);

            const persisted = store.getCanvas(WS, result.artifactId);
            expect(persisted?.content).toBe('# Spec');
            expect(persisted?.processId).toBe(PROCESS_ID);

            expect(emitProcessEvent).toHaveBeenCalledWith(PROCESS_ID, expect.objectContaining({
                type: 'canvas-updated',
                canvasUpdate: expect.objectContaining({ canvasId: result.artifactId, revision: 1, editor: 'ai' }),
            }));
        });

        it('rejects create without title or content', async () => {
            const { write } = buildTools();
            expect(((await write.handler({ content: 'x' } as any)) as any).success).toBe(false);
            expect(((await write.handler({ title: 't' } as any)) as any).success).toBe(false);
        });

        it('creates a code canvas with a language', async () => {
            const { write } = buildTools();
            const result = await write.handler({
                title: 'Parser',
                content: 'def parse(): pass',
                kind: 'code',
                language: 'python',
            }) as any;

            expect(result.success).toBe(true);
            expect(result.kind).toBe('code');
            expect(result.language).toBe('python');
            expect(store.getCanvas(WS, result.artifactId)?.language).toBe('python');
        });

        it('creates an SVG artifact stored as code with language "svg" (AC-05)', async () => {
            const { write } = buildTools();
            const svgContent = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" fill="green"/></svg>';
            const result = await write.handler({
                title: 'Circle',
                content: svgContent,
                kind: 'svg',
            }) as any;

            expect(result.success).toBe(true);
            expect(result.kind).toBe('svg');
            expect(result.language).toBeUndefined();

            const persisted = store.getCanvas(WS, result.artifactId);
            expect(persisted?.type).toBe('code');
            expect(persisted?.language).toBe('svg');
            expect(persisted?.content).toBe(svgContent);
        });

        it('rejects an unknown kind', async () => {
            const { write } = buildTools();
            const result = await write.handler({ title: 'X', content: 'x', kind: 'webview' } as any) as any;
            expect(result.success).toBe(false);
            expect(result.error).toContain('kind');
        });

        it('persists a declared purpose on the canvas descriptor', async () => {
            const { write } = buildTools();
            const result = await write.handler({ title: 'Plan', content: '# Plan', purpose: 'plan' }) as any;

            expect(result.success).toBe(true);
            expect(store.getCanvas(WS, result.artifactId)?.purpose).toBe('plan');
        });
    });

    describe('write_artifact — update', () => {
        it('applies targeted edits with the expected revision and emits an SSE event', async () => {
            const { write } = buildTools();
            const created = await write.handler({ title: 'Doc', content: 'alpha beta' }) as any;
            emitProcessEvent.mockClear();

            const result = await write.handler({
                artifactId: created.artifactId,
                edits: [{ oldText: 'beta', newText: 'gamma' }],
                expectedRevision: 1,
            }) as any;

            // Updates name the artifact so chat cards can label it.
            expect(result).toMatchObject({ success: true, revision: 2, title: 'Doc', kind: 'markdown' });
            expect(store.getCanvas(WS, created.artifactId)?.content).toBe('alpha gamma');
            expect(emitProcessEvent).toHaveBeenCalledTimes(1);
        });

        it('reports a revision conflict and tells the model to re-read', async () => {
            const { write } = buildTools();
            const created = await write.handler({ title: 'Doc', content: 'v1' }) as any;
            // Simulate a user edit bumping the revision
            store.updateCanvas(WS, created.artifactId, { content: 'v2 (user)', editor: 'user' });
            emitProcessEvent.mockClear();

            const result = await write.handler({
                artifactId: created.artifactId,
                content: 'v2 (ai)',
                expectedRevision: 1,
            }) as any;

            expect(result.success).toBe(false);
            expect(result.currentRevision).toBe(2);
            expect(result.error).toContain('read_artifact');
            expect(store.getCanvas(WS, created.artifactId)?.content).toBe('v2 (user)');
            expect(emitProcessEvent).not.toHaveBeenCalled();
        });

        it('returns an error updating an unknown canvas', async () => {
            const { write } = buildTools();
            const result = await write.handler({ artifactId: 'missing-000000', content: 'x' }) as any;
            expect(result.success).toBe(false);
            expect(result.error).toContain('not found');
        });

        it('rejects an update with no edits, content, or title', async () => {
            const { write } = buildTools();
            const created = await write.handler({ title: 'Doc', content: 'v1' }) as any;
            const result = await write.handler({ artifactId: created.artifactId } as any) as any;
            expect(result.success).toBe(false);
        });
    });

    describe('write_artifact — excalidraw', () => {
        const SKELETON_SCENE = JSON.stringify({
            type: 'excalidraw',
            elements: [{ id: 'box1', type: 'rectangle', x: 0, y: 0, width: 120, height: 60 }],
            appState: { viewBackgroundColor: '#ffffff' },
        });

        it('creates an excalidraw canvas and persists a normalized complete scene', async () => {
            const { write, read } = buildTools();
            const created = await write.handler({ title: 'Arch', content: SKELETON_SCENE, kind: 'excalidraw' }) as any;

            expect(created.success).toBe(true);
            expect(created.kind).toBe('excalidraw');
            expect(store.getCanvas(WS, created.artifactId)?.type).toBe('excalidraw');

            const result = await read.handler({ artifactId: created.artifactId }) as any;
            expect(result.success).toBe(true);
            const scene = JSON.parse(result.content);
            expect(Array.isArray(scene.elements)).toBe(true);
            expect(typeof scene.appState).toBe('object');
            // Skeleton element completed with Excalidraw bookkeeping fields.
            const el = scene.elements[0];
            expect(el.id).toBe('box1');
            expect(el.isDeleted).toBe(false);
            expect(el.groupIds).toEqual([]);
            expect(typeof el.versionNonce).toBe('number');
            expect(typeof el.seed).toBe('number');
            // read_artifact flags excalidraw artifacts so the model uses full rewrites.
            expect(result.note).toMatch(/scene JSON/i);
        });

        it('rejects targeted edits on an excalidraw canvas with a clear error', async () => {
            const { write } = buildTools();
            const created = await write.handler({ title: 'Arch', content: SKELETON_SCENE, kind: 'excalidraw' }) as any;

            const result = await write.handler({
                artifactId: created.artifactId,
                edits: [{ oldText: 'rectangle', newText: 'ellipse' }],
                expectedRevision: 1,
            }) as any;

            expect(result.success).toBe(false);
            expect(result.error).toMatch(/excalidraw/i);
            expect(result.error).toMatch(/full scene|content|rewrite/i);
            // Unchanged on disk.
            expect(store.getCanvas(WS, created.artifactId)?.revision).toBe(1);
        });

        it('normalizes a full-scene content rewrite on update', async () => {
            const { write, read } = buildTools();
            const created = await write.handler({ title: 'Arch', content: SKELETON_SCENE, kind: 'excalidraw' }) as any;

            const next = JSON.stringify({
                elements: [{ id: 'circle1', type: 'ellipse', x: 10, y: 10, width: 40, height: 40 }],
                appState: {},
            });
            const updated = await write.handler({
                artifactId: created.artifactId,
                content: next,
                expectedRevision: 1,
            }) as any;

            expect(updated.success).toBe(true);
            expect(updated.revision).toBe(2);
            const scene = JSON.parse(store.getCanvas(WS, created.artifactId)!.content);
            expect(scene.elements[0].id).toBe('circle1');
            expect(scene.elements[0].isDeleted).toBe(false);
        });

        it('returns a artifact:// embed marker on create and update', async () => {
            const { write } = buildTools();
            const created = await write.handler({ title: 'Arch', content: SKELETON_SCENE, kind: 'excalidraw' }) as any;
            expect(created.embed).toBe(`artifact://${created.artifactId}`);

            const updated = await write.handler({
                artifactId: created.artifactId,
                content: JSON.stringify({ elements: [], appState: {} }),
                expectedRevision: 1,
            }) as any;
            expect(updated.success).toBe(true);
            expect(updated.embed).toBe(`artifact://${created.artifactId}`);
        });

        it('does not return an embed marker for non-excalidraw canvases', async () => {
            const { write } = buildTools();
            const md = await write.handler({ title: 'Doc', content: '# hi' }) as any;
            expect(md.embed).toBeUndefined();
        });

        it('rejects an invalid scene on create', async () => {
            const { write } = buildTools();
            const badJson = await write.handler({ title: 'Bad', content: '{ not json', kind: 'excalidraw' }) as any;
            expect(badJson.success).toBe(false);

            const notArray = await write.handler({
                title: 'Bad2',
                content: JSON.stringify({ elements: 'nope', appState: {} }),
                kind: 'excalidraw',
            }) as any;
            expect(notArray.success).toBe(false);
            expect(notArray.error).toMatch(/elements/i);
        });
    });

    describe('read_artifact', () => {
        it('returns content and revision', async () => {
            const { write, read } = buildTools();
            const created = await write.handler({ title: 'Doc', content: 'hello' }) as any;

            const result = await read.handler({ artifactId: created.artifactId }) as any;
            expect(result).toMatchObject({
                success: true,
                artifactId: created.artifactId,
                title: 'Doc',
                revision: 1,
                content: 'hello',
            });
        });

        it('returns an error for an unknown canvas', async () => {
            const { read } = buildTools();
            const result = await read.handler({ artifactId: 'missing-000000' }) as any;
            expect(result.success).toBe(false);
        });
    });

    describe('artifact comments', () => {
        // Stored comment ids are UUIDs; c1 / c2 / c3 name fixed ones.
        const ids: Record<string, string> = {
            c1: '00000000-0000-4000-8000-000000000001', c2: '00000000-0000-4000-8000-000000000002', c3: '00000000-0000-4000-8000-000000000003',
        };
        const comment = (name: string, selectedText: string, status: 'open' | 'sent' | 'resolved' = 'sent') => ({
            id: ids[name], selectedText, comment: `about ${name}`, status, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
        });

        it('read_artifact lists the comments still waiting on the AI', async () => {
            const { write, read } = buildTools();
            const created = await write.handler({ title: 'Doc', content: 'alpha' }) as any;
            store.updateComments(WS, created.artifactId, () => [comment('c1', 'alpha'), comment('c2', ''), comment('c3', 'x', 'resolved')]);

            const result = await read.handler({ artifactId: created.artifactId }) as any;
            expect(result.comments).toEqual([
                { id: ids.c1, on: 'alpha', comment: 'about c1' },
                { id: ids.c2, on: '(whole artifact)', comment: 'about c2' },
            ]);
            store.updateComments(WS, created.artifactId, () => []);
            expect((await read.handler({ artifactId: created.artifactId }) as any).comments).toBeUndefined();
        });

        it('reply_artifact_comment adds an AI reply and resolves on request', async () => {
            const { write, replyComment } = buildTools();
            expect(replyComment.name).toBe('reply_artifact_comment');
            const created = await write.handler({ title: 'Doc', content: 'alpha' }) as any;
            store.updateComments(WS, created.artifactId, () => [comment('c1', 'alpha'), comment('c2', '')]);

            expect(await replyComment.handler({ artifactId: created.artifactId, commentId: ids.c1, text: ' Renamed it. ', resolve: true }))
                .toMatchObject({ success: true, resolved: true });
            expect(await replyComment.handler({ artifactId: created.artifactId, commentId: ids.c2, text: 'Which section?' }))
                .toMatchObject({ success: true, resolved: false });

            const [c1, c2] = store.readComments(WS, created.artifactId)!;
            expect(c1.status).toBe('resolved');
            expect(c1.replies).toEqual([expect.objectContaining({ author: 'AI', isAI: true, text: 'Renamed it.' })]);
            expect(c2.status).toBe('sent');
            expect(c2.replies?.[0].text).toBe('Which section?');
        });

        it('reply_artifact_comment reports unknown artifacts, comments and empty text', async () => {
            const { write, replyComment } = buildTools();
            const created = await write.handler({ title: 'Doc', content: 'alpha' }) as any;
            expect(await replyComment.handler({ artifactId: 'missing-000000', commentId: 'c1', text: 'hi' })).toMatchObject({ success: false });
            expect(await replyComment.handler({ artifactId: created.artifactId, commentId: 'nope', text: 'hi' }))
                .toMatchObject({ success: false, error: expect.stringContaining('Comment not found') });
            expect(await replyComment.handler({ artifactId: created.artifactId, commentId: 'nope', text: '  ' })).toMatchObject({ success: false });
        });
    });

    describe('html artifacts', () => {
        it('creates an html artifact with an inline embed marker', async () => {
            const { write, read } = buildTools();
            const created = await write.handler({ title: 'Page', content: '<h1>Hi</h1>', kind: 'html' }) as any;
            expect(created).toMatchObject({ success: true, kind: 'html', embed: `artifact://${created.artifactId}` });
            expect(store.getCanvas(WS, created.artifactId)?.type).toBe('html');
            expect(await read.handler({ artifactId: created.artifactId })).toMatchObject({ kind: 'html', content: '<h1>Hi</h1>' });
        });

        it('sends images to save_artifact_file', async () => {
            const { write } = buildTools();
            const result = await write.handler({ title: 'Pic', content: 'x', kind: 'image' as any }) as any;
            expect(result.success).toBe(false);
            expect(result.error).toMatch(/save_artifact_file/);
        });
    });

    describe('save_artifact_file', () => {
        // One tiny valid PNG (1x1, transparent).
        const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
        let workDir: string;

        beforeEach(() => {
            workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-artifact-file-'));
        });
        afterEach(() => fs.rmSync(workDir, { recursive: true, force: true }));

        function writeFile(name: string, bytes: Buffer | string): string {
            const file = path.join(workDir, name);
            fs.writeFileSync(file, bytes);
            return file;
        }

        it('saves a PNG as an image artifact, stored base64 with its type', async () => {
            const { saveFile, read } = buildTools();
            expect(saveFile.name).toBe('save_artifact_file');
            const result = await saveFile.handler({ sourcePath: writeFile('chart.png', PNG) }) as any;
            expect(result).toMatchObject({ success: true, kind: 'image', title: 'chart.png', created: true });
            expect(result.embed).toBe(`artifact://${result.artifactId}`);
            const record = store.getCanvas(WS, result.artifactId)!;
            expect(record).toMatchObject({ type: 'image', mimeType: 'image/png', processId: PROCESS_ID });
            expect(Buffer.from(record.content, 'base64').equals(PNG)).toBe(true);
            expect(fs.existsSync(path.join(dataDir, 'repos', WS, 'artifacts', result.artifactId))).toBe(true);
            // The model gets a description, never the base64 bytes.
            const readBack = await read.handler({ artifactId: result.artifactId }) as any;
            expect(readBack).toMatchObject({ kind: 'image', mimeType: 'image/png', byteSize: PNG.length });
            expect(readBack).not.toHaveProperty('content');
            expect(emitProcessEvent).toHaveBeenCalled();
        });

        it('saves HTML and SVG files as text artifacts', async () => {
            const { saveFile } = buildTools();
            const html = await saveFile.handler({ sourcePath: writeFile('report.HTML', '<p>ok</p>'), title: 'Report' }) as any;
            expect(html).toMatchObject({ success: true, kind: 'html', title: 'Report' });
            expect(store.getCanvas(WS, html.artifactId)?.content).toBe('<p>ok</p>');
            const svg = await saveFile.handler({ sourcePath: writeFile('logo.svg', '<svg/>') }) as any;
            expect(svg).toMatchObject({ success: true, kind: 'svg' });
            expect(store.getCanvas(WS, svg.artifactId)).toMatchObject({ type: 'code', language: 'svg' });
        });

        it('replaces an artifact of the same kind and checks the revision', async () => {
            const { saveFile, write } = buildTools();
            const first = await saveFile.handler({ sourcePath: writeFile('a.png', PNG) }) as any;
            const replaced = await saveFile.handler({ sourcePath: writeFile('b.png', PNG), artifactId: first.artifactId, expectedRevision: 1 }) as any;
            expect(replaced).toMatchObject({ success: true, revision: 2, kind: 'image', embed: `artifact://${first.artifactId}` });
            const stale = await saveFile.handler({ sourcePath: writeFile('c.png', PNG), artifactId: first.artifactId, expectedRevision: 1 }) as any;
            expect(stale).toMatchObject({ success: false, currentRevision: 2 });
            const wrongKind = await saveFile.handler({ sourcePath: writeFile('d.html', '<p/>'), artifactId: first.artifactId }) as any;
            expect(wrongKind.success).toBe(false);
            const wrongImage = await saveFile.handler({ sourcePath: writeFile('e.gif', PNG), artifactId: first.artifactId }) as any;
            expect(wrongImage.success).toBe(false);
            // Image bytes never change through text writes.
            const text = await write.handler({ artifactId: first.artifactId, content: 'x' }) as any;
            expect(text.success).toBe(false);
            const rename = await write.handler({ artifactId: first.artifactId, title: 'Renamed' }) as any;
            expect(rename.success).toBe(true);
        });

        it('refuses relative paths, unsupported types and files outside the read roots', async () => {
            const { saveFile } = buildTools();
            expect(await saveFile.handler({ sourcePath: 'chart.png' })).toMatchObject({ success: false });
            expect(await saveFile.handler({ sourcePath: writeFile('notes.txt', 'x') })).toMatchObject({ success: false });
            expect(await saveFile.handler({ sourcePath: path.join(workDir, 'missing.png') })).toMatchObject({ success: false });
            // dataDir lives under the temp dir too, so pick a root that is neither temp nor workspace.
            const outside = await saveFile.handler({ sourcePath: path.join(path.parse(workDir).root, 'etc', 'hostname.png') }) as any;
            expect(outside.success).toBe(false);
        });
    });

    it('does not emit SSE events when process context is missing', async () => {
        const { write } = createCanvasTools({ dataDir, workspaceId: WS, canvasStore: store });
        const result = await write.handler({ title: 'Doc', content: 'x' }) as any;
        expect(result.success).toBe(true);
        expect(emitProcessEvent).not.toHaveBeenCalled();
    });
});
