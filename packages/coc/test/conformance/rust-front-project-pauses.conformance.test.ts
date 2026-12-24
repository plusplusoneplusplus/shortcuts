/**
 * Pausing a project, restarting its chat and resetting it on a coc-server without a Node server
 * (`COC_SERVER_WITHOUT_NODE`), and a paused project after a restart. The CLI is the fake one of other
 * tests. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { timestampNow } from '@bufbuild/protobuf/wkt';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { ChatService, ProjectService } from '@plusplusoneplusplus/coc-api';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const ID = 'group-pauses';
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 30_000, interval: 100 });

describe.skipIf(why !== undefined)(`Pausing projects without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let front: RustFront;
    let main: string;

    const client = <T extends Parameters<typeof createClient>[0]>(service: T) =>
        createClient(service, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));
    const sql = (query: string, ...values: string[]) => {
        const database = new NativeDatabase(path.join(dir, 'data/processes.db'));
        try {
            return database.prepare(query).all(...values) as Record<string, unknown>[];
        } finally {
            database.close();
        }
    };
    const group = path.join('data/repos', ID, 'group.json');
    const project = () => JSON.parse(fs.readFileSync(path.join(dir, group), 'utf8')) as Record<string, unknown>;
    const status = (id: string) => sql('SELECT status FROM processes WHERE id = ?', id)[0]?.status;
    const reaches = (id: string, wanted: string) => until(() => expect(status(id)).toBe(wanted));
    const said = (id: string) => sql("SELECT content FROM conversation_turns WHERE process_id = ? AND role = 'user' ORDER BY turn_index", id).map(turn => String(turn.content));
    const create = async (repoId: string, text: string) =>
        (await client(ChatService).createChat({ repoId, text, model: { provider: 'copilot' } })).chat!.id;
    const pause = (paused: boolean) => client(ProjectService).updateProject({
        project: { id: ID, pausedAt: paused ? timestampNow() : undefined }, updateMask: { paths: ['paused_at'] },
    });
    const start = async () => { front = await startWithoutNode(dir, 'ws'); };

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-pauses-')));
        await start();
        const rootPath = path.join(dir, 'data/repos', ID, 'workspace');
        fs.mkdirSync(rootPath, { recursive: true });
        fs.writeFileSync(path.join(dir, group), JSON.stringify({ name: 'Pauses', members: [], remoteRepos: [] }));
        await client(ProjectService).createRepo({ id: ID, rootPath, name: 'Pauses' });
        main = await create(ID, 'please wait');
        await reaches(main, 'running');
        fs.writeFileSync(path.join(dir, group), JSON.stringify({ ...project(), orchestratorProcessId: main }));
    }, 120_000);

    afterAll(async () => {
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('a pause stops the chats and holds new ones, and a resume lets them go on', async () => {
        await until(() => expect(fs.readFileSync(path.join(dir, 'cli.log'), 'utf8')).toContain('please wait'));
        await pause(true);
        expect(project()).toMatchObject({ pausedAt: expect.any(String), pausedChats: [main] });
        await reaches(main, 'cancelled');
        const held = await create(ID, 'held back');
        await new Promise(done => setTimeout(done, 1500));
        expect(status(held)).toBe('queued');

        await pause(false);
        expect(project()).not.toHaveProperty('pausedAt');
        await reaches(held, 'completed');
        await until(() => expect(said(main).at(-1)).toContain('has now resumed'));
        await reaches(main, 'completed');
    }, 120_000);

    it('a paused project is still held after a restart', async () => {
        await pause(true);
        await front.kill();
        await start();
        const held = await create(ID, 'after the restart');
        await new Promise(done => setTimeout(done, 1500));
        expect(status(held)).toBe('queued');
        await pause(false);
        await reaches(held, 'completed');
    }, 120_000);

    it('the project chat is restarted and reset, but not reset while it works', async () => {
        const projects = client(ProjectService);
        await client(ChatService).sendMessage({ chatId: main, workspaceId: ID, text: 'please wait' });
        await reaches(main, 'running');
        await expect(projects.resetProjectChat({ projectId: ID })).rejects.toThrow('must be idle');
        await projects.restartProjectChat({ projectId: ID });
        await reaches(main, 'cancelled');
        await until(() => projects.resetProjectChat({ projectId: ID }));
        expect(said(main)).toEqual([]);
        // The hold on the chat is gone with the reset.
        await client(ChatService).sendMessage({ chatId: main, workspaceId: ID, text: 'start over' });
        await until(() => expect(said(main)).toHaveLength(1));
        await reaches(main, 'completed');
    }, 120_000);
});
