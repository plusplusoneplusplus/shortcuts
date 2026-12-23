/**
 * Repo chats move into their project and back the same way whoever does it:
 * coc-server (`COC_STORE_OWNER_PROJECTS=server`) or Node. The other two jobs
 * run on a clock; `packages/coc-native/rust/server/tests/projects.rs` covers them.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { ProjectService } from '@plusplusoneplusplus/coc-api';
import { sidenoteFileName } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { CanvasStore } from '../../src/server/canvas/canvas-store';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();

describe.skipIf(why !== undefined).each(['node', 'server'])(`project upkeep by %s${why ? ` [skipped: ${why}]` : ''}`, owner => {
    let dir: string;
    let front: RustFront;
    let store: SqliteProcessStore;
    const projects = () => createClient(ProjectService, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));
    const ownerOf = async (id: string) => (await store.getProcess(id))?.metadata?.workspaceId;
    const notes = (workspace: string) => path.join(front.dataDir, 'repos', workspace, 'chat-sidenotes', sidenoteFileName('idle'));

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-project-upkeep-')));
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_PROJECTS: owner });
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        await projects().createRepo({ id: 'ws-a', rootPath: dir, name: 'a' });
        for (const id of ['idle', 'bot']) {
            await store.addProcess({
                id, type: 'chat', promptPreview: id, fullPrompt: id, status: 'completed', startTime: new Date(), endTime: new Date(),
                metadata: { type: 'chat', workspaceId: 'ws-a', ...(id === 'bot' ? { botControl: { owner: 'x' } } : {}) },
            } as unknown as AIProcess);
        }
        fs.mkdirSync(path.dirname(notes('ws-a')), { recursive: true });
        fs.writeFileSync(notes('ws-a'), '[]');
    }, 180_000);
    afterAll(async () => {
        store?.close();
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('moves a chat into the new project with its files, and back once the project is gone', async () => {
        const canvases = new CanvasStore(front.dataDir);
        const artifact = canvases.createCanvas({ workspaceId: 'ws-a', type: 'markdown', title: 'Plan', content: '# hi', processId: 'idle' } as never);
        const kept = () => ['ws-a', project].map(id => canvases.listArtifacts(id).map(record => record.id));

        const project = (await projects().createProject({ name: 'P', repoIds: ['ws-a'] })).project!.id;
        // The files follow right after the chat's record.
        await vi.waitFor(async () => {
            expect(await ownerOf('idle')).toBe(project);
            expect(kept()).toEqual([[], [artifact.id]]);
        }, { timeout: 15_000, interval: 50 });
        expect(await ownerOf('bot')).toBe('ws-a');
        expect(fs.existsSync(notes(project))).toBe(true);

        await projects().deleteProject({ id: project });
        await vi.waitFor(async () => {
            expect(await ownerOf('idle')).toBe('ws-a');
            expect(kept()).toEqual([[artifact.id], []]);
        }, { timeout: 15_000, interval: 50 });
        expect(fs.existsSync(notes('ws-a'))).toBe(true);
        expect((await store.getProcess('idle'))?.metadata).not.toHaveProperty('migratedFromWorkspaceId');
        expect(front.log().includes('[coc-server] moved 1 chat(s) into projects')).toBe(owner === 'server');
    }, 60_000);
});
