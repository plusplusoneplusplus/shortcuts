/** ProjectService's artifacts folder calls, and what other calls answer while the folder is missing. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code } from '@connectrpc/connect';
import { ProjectService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { followProjectArtifacts, isArtifactsFolderMissing } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { CanvasStore } from '../../../src/server/canvas/canvas-store';
import { createRepoGroup } from '../../../src/server/workspaces/repo-group-workspace';
import { rustFrontUnavailable } from '../targets';
import { startFilesServer } from '../without-node';

describe.skipIf(rustFrontUnavailable())('ProjectService artifacts folder', { timeout: 30_000 }, () => {
    let tmp: string;
    let dataDir: string;
    let store: SqliteProcessStore;
    let server: Awaited<ReturnType<typeof startFilesServer>>;
    let projectId: string;
    let plan: string;

    const projects = () => createCocClient(ProjectService, createCocTransport({ baseUrl: server.url }));
    const canvases = () => new CanvasStore(dataDir);
    const moveTo = async (to: string, leaveMissing = false) => {
        await projects().moveArtifactsFolder({ projectId, path: to, leaveMissing });
        return vi.waitFor(async () => {
            const { folder } = await projects().getArtifactsFolder({ projectId });
            expect(folder?.move?.running ?? false).toBe(false);
            expect(folder?.move?.error ?? '').toBe('');
            return folder!;
        });
    };

    beforeEach(async () => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-artifacts-folder-')));
        dataDir = path.join(tmp, 'data');
        fs.mkdirSync(dataDir);
        server = await startFilesServer(dataDir);
        store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        const rootPath = path.join(tmp, 'checkout');
        fs.mkdirSync(rootPath, { recursive: true });
        await store.registerWorkspace({ id: 'ws-v2-aaa', name: 'A', rootPath });
        projectId = (await createRepoGroup(dataDir, store, { name: 'Proj', members: ['ws-v2-aaa'] })).id;
        plan = canvases().createCanvas({ workspaceId: projectId, title: 'Plan', type: 'markdown', content: '# Plan', editor: 'ai' }).id;
    });

    afterEach(async () => {
        store?.close();
        await server?.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('moves the artifacts to a new folder and back', async () => {
        const target = path.join(tmp, 'My artifacts');
        const before = (await projects().getArtifactsFolder({ projectId })).folder;
        expect(before).toMatchObject({ path: '', defaultPath: path.join(dataDir, 'repos'), missingReason: '', artifactCount: 1 });
        expect(Number(before?.sizeBytes)).toBeGreaterThan(0);

        expect(await moveTo(target)).toMatchObject({ path: target, artifactCount: 1 });
        expect(fs.existsSync(path.join(target, projectId, plan))).toBe(true);
        expect(fs.existsSync(path.join(dataDir, 'repos', projectId, 'artifacts', plan))).toBe(false);
        expect(canvases().getCanvas(projectId, plan)?.content).toBe('# Plan');

        expect(await moveTo('')).toMatchObject({ path: '' });
        expect(canvases().getCanvas(projectId, plan)?.content).toBe('# Plan');
        await expect(projects().cancelArtifactsMove({ projectId })).resolves.toBeTruthy();
    });

    it('refuses a folder it can\'t use, and an unknown project', async () => {
        await expect(projects().moveArtifactsFolder({ projectId, path: 'relative' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(projects().moveArtifactsFolder({ projectId, path: path.join(dataDir, 'repos') }))
            .rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: 'Choose a folder outside CoC\'s data folder' });
        await expect(projects().getArtifactsFolder({ projectId: 'group-gone' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('says that the folder is missing until it is back or another one is chosen', async () => {
        const target = path.join(tmp, 'drive');
        await moveTo(target);
        fs.renameSync(target, `${target}-unplugged`);

        const missing = `Can't find the artifacts folder ${target}. Reconnect the drive, or put the folder back.`;
        expect((await projects().getArtifactsFolder({ projectId })).folder?.missingReason).toBe(missing);
        await expect(projects().moveArtifactsFolder({ projectId, path: '' })).rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: missing });
        const raw = await fetch(`${server.url}/api/raw?root=artifact&id=${projectId}&name=${plan}`);
        expect([raw.status, await raw.json()]).toEqual([503, { error: missing }]);
        let error: unknown;
        try { canvases().createCanvas({ workspaceId: projectId, title: 'New', type: 'markdown', content: 'x', editor: 'ai' }); } catch (caught) { error = caught; }
        expect(isArtifactsFolderMissing(error)).toBe(true);
        expect(fs.existsSync(target)).toBe(false);

        fs.renameSync(`${target}-unplugged`, target);
        expect(canvases().getCanvas(projectId, plan)?.content).toBe('# Plan');

        fs.renameSync(target, `${target}-unplugged`);
        expect(await moveTo('', true)).toMatchObject({ path: '', missingReason: '', artifactCount: 0 });
        expect(fs.existsSync(path.join(`${target}-unplugged`, projectId, plan))).toBe(true);
    });

    it('saves a thread\'s artifacts in the project\'s folder', async () => {
        const target = path.join(tmp, 'My artifacts');
        await moveTo(target);
        followProjectArtifacts(dataDir, 'sandbox-1', projectId);
        const { id } = canvases().createCanvas({ workspaceId: 'sandbox-1', title: 'Draft', type: 'markdown', content: 'draft', editor: 'ai' });
        expect(fs.existsSync(path.join(target, 'sandbox-1', id))).toBe(true);
        expect((await projects().getArtifactsFolder({ projectId })).folder?.artifactCount).toBe(2);
    });
});
