/**
 * The Copilot CLI's sessions and the built-in prompts must be the same whoever
 * answers: coc-server's lists must match Node's, and an import must store the
 * same chat. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ChatService, ExtensionService } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { oneServiceAnswer, sameServiceAnswer } from './front-parity';
import { overHttp } from './front-streams';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

interface Listed { sessions?: { sessionId: string; title: string }[]; total?: number; code?: string }
interface Imported { chatId: string; created?: boolean }

describe.skipIf(why !== undefined)(`Rust front CLI sessions${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let store: SqliteProcessStore;
    let tmp: string;
    const repo = (id: string) => path.join(tmp, id);

    function session(id: string, cwd: string, second: number, message: string | null, yaml: string[] = []): void {
        const dir = path.join(tmp, 'copilot', 'session-state', id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'workspace.yaml'), [`id: ${id}`, `cwd: ${cwd}`, 'client_name: github/cli', 'created_at: 2026-12-01T10:00:00.123Z', ...yaml, ''].join('\n'));
        const at = (n: number) => `2026-12-01T10:00:0${n}.000Z`;
        const lines = [
            { type: 'session.start', data: { sessionId: id, context: { cwd } }, timestamp: at(0) },
            ...(message === null ? [] : [
                { type: 'user.message', data: { content: message }, timestamp: at(1) },
                { type: 'assistant.message', data: { turnId: 'a1', content: 'Listing now.', model: 'gpt-5' }, timestamp: at(2) },
                { type: 'tool.execution_start', data: { toolCallId: 'c1', toolName: 'bash', arguments: { z: 1, command: 'ls' } }, timestamp: at(3) },
                { type: 'tool.execution_complete', data: { toolCallId: 'c1', success: true, result: { content: 'README.md' } }, timestamp: at(4) },
                { type: 'assistant.message', data: { turnId: 'a1', content: 'One généré file.' }, timestamp: at(5) },
            ]),
        ];
        const file = path.join(dir, 'events.jsonl');
        fs.writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
        fs.utimesSync(file, 1_796_000_000 + second, 1_796_000_000 + second + 0.4567);
    }
    const list = (request: object) => sameServiceAnswer<Listed>(front.url, ChatService, 'listCopilotCliSessions', request);
    const importInto = (repoId: string, sessionId: string, node: boolean) =>
        oneServiceAnswer(front.url, ChatService, 'importCopilotCliSession', { repoId, sessionId }, node);

    beforeAll(async () => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-cli-sessions-')));
        for (const id of ['ws-a', 'ws-b']) {fs.mkdirSync(repo(id));}
        session('here', path.join(repo('ws-a'), 'src'), 1, 'List\nthe files', ['branch: main']);
        session('elsewhere', path.join(tmp, 'Other'), 2, 'Hi', ['summary: Build fix']);
        session('empty', repo('ws-a'), 3, null);
        front = await startRustFront('127.0.0.1', {
            COC_SERVICE_OWNER_CHAT_SERVICE: 'server', COC_SERVICE_OWNER_EXTENSION_SERVICE: 'server', COC_STORE_OWNER_SQLITE: 'server',
            COPILOT_HOME: path.join(tmp, 'copilot'),
        });
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        for (const id of ['ws-a', 'ws-b']) {await store.registerWorkspace({ id, name: id, rootPath: repo(id) });}
    }, 90_000);

    afterAll(async () => {
        store?.close();
        await front?.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('list the sessions of a repo', async () => {
        const all = await list({ repoId: 'ws-a' });
        expect(all.sessions!.map(s => [s.sessionId, s.title])).toEqual([['elsewhere', 'Build fix'], ['here', 'List the files']]);
        expect((await list({ repoId: 'ws-a', repoFolderOnly: true })).sessions!.map(s => s.sessionId)).toEqual(['here']);
        expect((await list({ repoId: 'ws-a', query: ' OTHER ' })).sessions!.map(s => s.sessionId)).toEqual(['elsewhere']);
        expect(await list({ repoId: 'ws-a', pageSize: 1, offset: 1 })).toMatchObject({ sessions: [{ sessionId: 'here' }], total: 2 });
        expect((await list({ repoId: 'ws-a', pageSize: -1, offset: -1 })).sessions).toHaveLength(2);
        expect(await list({ repoId: 'nope' })).toMatchObject({ code: 'not_found' });
        expect(await list({})).toMatchObject({ code: 'invalid_argument' });
    }, 60_000);

    it('import a session as the same chat', async () => {
        const seen = [];
        for (const [repoId, node] of [['ws-a', true], ['ws-b', false]] as const) {
            const changes = await overHttp(front.url, 'json', { subscriptions: [{ id: 'c', changes: { topics: ['chats'] } }] }, true);
            await vi.waitFor(() => { expect(changes.sent.join('\n')).toContain('synced'); }, 10_000);
            // Two at once make one chat.
            const [first, second] = await Promise.all([importInto(repoId, 'here', node), importInto(repoId, 'here', node)]);
            const { chatId } = first.body as Imported;
            expect(chatId).toMatch(/^queue_\d{13}-[a-z0-9]{1,7}$/);
            expect((second.body as Imported).chatId).toBe(chatId);
            expect(first.byFront).toBe(!node);
            const again = await importInto(repoId, 'here', node);
            expect(again.body).toEqual({ chatId });
            expect((await list({ repoId })).sessions!.map(s => s.sessionId)).toEqual(['elsewhere']);
            // The open pages hear of the new chat.
            await vi.waitFor(() => { expect(changes.sent.join('\n')).toContain(chatId); }, 10_000);
            changes.close();
            const record = { chat: await store.getProcess(chatId), seen: store.getSeenMap(repoId)[chatId] };
            seen.push(JSON.parse(JSON.stringify(record).replaceAll(chatId, 'ID').replaceAll(JSON.stringify(repo(repoId)).slice(1, -1), 'ROOT').replaceAll(repoId, 'REPO')
                .replace(/"20(?!26-12-01)\d\d-\d\d-\d\dT[\d:.]+Z"/g, '"NOW"')) as { chat: object });
        }
        expect(seen[1]).toEqual(seen[0]);
        expect(seen[1].chat).toMatchObject({ title: 'List the files', workingDirectory: 'ROOT', sdkSessionId: 'here' });
    }, 60_000);

    it('refuse the same imports', async () => {
        for (const [repoId, sessionId, code] of [
            ['ws-a', '../x', 'invalid_argument'], ['ws-a', '', 'invalid_argument'], ['', 'here', 'invalid_argument'],
            ['nope', 'here', 'not_found'], ['ws-a', 'missing', 'not_found'],
        ]) {
            const [node, rust] = [await importInto(repoId, sessionId, true), await importInto(repoId, sessionId, false)];
            expect(rust, `${repoId} ${sessionId}`).toEqual({ ...node, byFront: true });
            expect(rust.body).toMatchObject({ code });
        }
    }, 60_000);

    it('list the built-in prompts, which are read-only', async () => {
        const same = <T>(method: string, request: object) => sameServiceAnswer<T>(front.url, ExtensionService, method, request);
        const kinds = ['EXTENSION_KIND_PROMPT'];
        const { extensions } = await same<{ extensions: { id: string }[] }>('listExtensions', { kinds });
        expect(extensions.map(e => e.id)).toContain('prompt:follow-up-suggestions');
        for (const { id } of extensions) {await same('getExtension', { id });}
        expect(await same('getExtension', { id: 'prompt:nope' })).toMatchObject({ code: 'not_found' });
        const id = 'prompt:read-only-mode';
        expect(await same('installExtension', { kind: kinds[0], source: 'x' })).toMatchObject({ code: 'invalid_argument' });
        expect(await same('updateExtension', { extension: { id }, updateMask: 'globalSetting' })).toMatchObject({ code: 'invalid_argument' });
        expect(await same('deleteExtension', { id })).toMatchObject({ code: 'invalid_argument' });
    }, 60_000);
});
