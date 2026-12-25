/**
 * Import and wipe on a coc-server without a Node server (`COC_SERVER_WITHOUT_NODE`): what was exported
 * comes back, the queue starts empty, and the server goes on working. Every folder here is
 * temporary. What an import and a wipe store and delete is compared with Node in
 * `rust-front-data-transfer`. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { overHttp, until } from './front-streams';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const REPO = 'ws-own-import';

describe.skipIf(why !== undefined)(`Import and wipe without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let front: RustFront;

    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    async function call(method: string, request: object = {}): Promise<any> {
        const answer = await fetch(`${front.url}/rpc/coc.v1.${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) });
        const text = await answer.text();
        if (!answer.ok) {throw new Error(`${method} ${answer.status}: ${text}`);}
        return JSON.parse(text);
    }
    const chat = async (text: string): Promise<string> => (await call('ChatService/CreateChat', { repoId: REPO, text, title: text, model: { provider: 'copilot' } })).chat.id;
    const state = async (id: string): Promise<string | undefined> => (await call('ChatService/GetChat', { id })).chat.state;
    const becomes = (id: string, wanted: string) => vi.waitFor(async () => expect(await state(id)).toBe(wanted), { timeout: 30_000, interval: 100 });
    const register = () => call('ProjectService/CreateRepo', { id: REPO, rootPath: path.join(dir, 'repo'), name: 'Import' });
    /** What the agent got. */
    const sent = () => fs.readFileSync(path.join(dir, 'cli.log'), 'utf8');
    const imported = async (body: string, mode: string) => {
        const answer = await fetch(`${front.url}/api/admin/import?mode=${mode}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
        return { status: answer.status, body: await answer.json() };
    };
    const rows = (sql: string) => {
        const db = new NativeDatabase(path.join(dir, 'data/processes.db'));
        try {return db.prepare(sql).all();} finally {db.close();}
    };
    const count = (table: string) => rows(`SELECT 1 FROM ${table}`).length;

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-own-import-')));
        front = await startWithoutNode(dir, REPO);
        await register();
    }, 120_000);

    afterAll(async () => {
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('puts back what was exported, with an empty queue', async () => {
        const done = await chat('hello');
        await becomes(done, 'CHAT_STATE_IDLE');
        const exported = await (await fetch(`${front.url}/api/admin/export`)).text();
        expect(JSON.parse(exported).metadata.processCount).toBe(1);
        await call('ChatService/UpdateQueue', { repoId: REPO, controls: { paused: true }, updateMask: 'paused' });
        const later = await chat('waits when all is replaced');
        expect(count('queue_tasks')).toBeGreaterThan(0);

        const watch = await overHttp(front.url, 'json', { subscriptions: [{ id: 'all', changes: {} }] }, false);
        expect(await imported(exported, 'replace')).toMatchObject({ status: 200, body: { importedProcesses: 1, errors: [] } });
        await until('the import to show', () => ['chats', 'projects', 'repos', 'queue', 'tasks', 'notes', 'schedules', 'comments', 'canvases'].every(topic => watch.sent.join('').includes(`"topic":"${topic}"`)));
        watch.close();

        expect(await state(done)).toBe('CHAT_STATE_IDLE');
        await expect(state(later)).rejects.toThrow('GetChat');
        expect(count('processes')).toBe(1);
        expect(count('queue_tasks')).toBe(0);
        // The pause went with the queue.
        await becomes(await chat('after the import'), 'CHAT_STATE_IDLE');
        expect(sent()).not.toContain('waits when all is replaced');
    }, 120_000);

    it('adds what is missing', async () => {
        const kept = await chat('kept');
        await becomes(kept, 'CHAT_STATE_IDLE');
        const exported = JSON.parse(await (await fetch(`${front.url}/api/admin/export`)).text());
        exported.processes = [{ ...exported.processes[0], id: 'chat-merged' }];
        expect(await imported(JSON.stringify(exported), 'merge')).toMatchObject({ status: 200, body: { importedProcesses: 1, errors: [] } });
        expect([await state(kept), await state('chat-merged')]).toEqual(['CHAT_STATE_IDLE', 'CHAT_STATE_IDLE']);
    }, 60_000);

    it('deletes everything, also what still runs or waits, and works on', async () => {
        // It takes some seconds.
        const running = await chat('use the context');
        await until('the chat to run', () => sent().includes('use the context'));
        await chat('waits when all is deleted');
        const { deleted } = await call('ServerService/WipeData');
        expect(Number(deleted.processes)).toBeGreaterThan(0);
        expect(deleted.errors ?? []).toEqual([]);
        expect(['processes', 'conversation_turns', 'workspaces'].map(count)).toEqual([0, 0, 0]);
        expect(rows('SELECT id, status, display_name FROM queue_tasks')).toEqual([]);
        await register();
        const next = await chat('after the wipe');
        await becomes(next, 'CHAT_STATE_IDLE');
        // The one that ran has ended by now.
        await new Promise(resolve => setTimeout(resolve, 5_000));
        expect(count('queue_tasks')).toBe(1);
        await expect(state(running)).rejects.toThrow('GetChat');
        expect(sent()).not.toContain('waits when all is deleted');
    }, 60_000);
});
