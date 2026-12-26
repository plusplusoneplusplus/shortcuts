/**
 * Freehand on a coc-server without a Node server, which can't run it: a chat says so, and one that ran
 * before can still be read. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ChatService, ChatView, createCocClient, createCocTransport, ProjectService } from '@plusplusoneplusplus/coc-api';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const REPO = 'ws-own-freehand';
const CANNOT = "Freehand can't run in this version of CoC. Choose another agent.";

describe.skipIf(why !== undefined)(`Freehand without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let front: RustFront;

    const chats = () => createCocClient(ChatService, createCocTransport({ baseUrl: front.url }));

    function stored(id: string): { status: string; error: string | null; metadata: string } {
        const db = new NativeDatabase(path.join(front.dataDir, 'processes.db'));
        try {
            return db.prepare('SELECT status, error, metadata FROM processes WHERE id = ?').get(id) as never;
        } finally {
            db.close();
        }
    }

    const ends = (id: string, status: string) =>
        vi.waitFor(() => { expect(stored(id)).toMatchObject({ status }); return stored(id); }, { timeout: 30_000, interval: 100 });

    /** The words of each message. */
    const said = async (id: string) => (await chats().listMessages({ chatId: id })).messages
        .map(({ parts }) => parts.flatMap(({ kind }) => kind.case === 'text' ? [kind.value] : []));

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-own-freehand-')));
        front = await startWithoutNode(dir, REPO, {}, 'freehand:\n  enabled: true\n');
        await createCocClient(ProjectService, createCocTransport({ baseUrl: front.url })).createRepo({ id: REPO, rootPath: path.join(dir, 'repo'), name: 'Freehand' });
    }, 90_000);

    afterAll(async () => {
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('fails a new chat with the reason, and keeps it', async () => {
        const { chat } = await chats().createChat({ repoId: REPO, text: 'hello', title: 'New', model: { provider: 'freehand' } });
        expect((await ends(chat!.id, 'failed')).error).toBe(CANNOT);
        expect(await said(chat!.id)).toEqual([['hello']]);
    }, 60_000);

    it('shows a chat of before, and says so when it is to go on', async () => {
        const { chat } = await chats().createChat({ repoId: REPO, text: 'hello', title: 'Old', model: { provider: 'copilot' } });
        const id = chat!.id;
        const { metadata } = await ends(id, 'completed');
        const before = await said(id);
        expect(before).toHaveLength(2);
        const db = new NativeDatabase(path.join(front.dataDir, 'processes.db'));
        db.prepare("UPDATE processes SET metadata = ?, active_provider_session = json_set(active_provider_session, '$.provider', 'freehand') WHERE id = ?")
            .run(JSON.stringify({ ...JSON.parse(metadata), provider: 'freehand' }), id);
        db.close();

        const read = await chats().getChat({ id, view: ChatView.FULL });
        expect(read.chat).toMatchObject({ title: 'Old', model: { provider: 'freehand' } });
        expect(await said(id)).toEqual(before);

        await chats().sendMessage({ chatId: id, text: 'and now?' });
        expect((await ends(id, 'failed')).error).toBe(CANNOT);
        expect((await said(id)).slice(0, 3)).toEqual([...before, ['and now?']]);
    }, 60_000);
});
