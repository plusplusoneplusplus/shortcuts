/**
 * A chat reads the same from coc-server without a Node server as from one with
 * it: its pull requests, where it runs, its folder, its checkouts and its pad.
 * Both servers run on the same data, one after the other. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-web';
import { toJson } from '@bufbuild/protobuf';
import { ChatPadStore, DocumentCollection, GLOBAL_WORKSPACE_ID, PullRequestChatBindingStore } from '@plusplusoneplusplus/coc-native';
import { ChatService, ChatView, GetChatResponseSchema, ListChatsResponseSchema, ProjectService, PullRequestState } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { GITHUB_TOKEN, startFakeGitHub, type FakeGitHub } from '../helpers/fake-github';
import { everythingInRust } from '../helpers/rust-switches';
import { addChat, ended } from './front-chats';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const REPO = 'app';
const CHATS: Record<string, string> = {
    plain: REPO, queue_filed: REPO, elsewhere: 'gone', global: GLOBAL_WORKSPACE_ID, boxed: 'sandbox-sb1', closed: 'sandbox-sb2',
};
const NODE = { COC_STORE_OWNER_SQLITE: 'server', COC_SERVICE_OWNER_CHAT_SERVICE: 'server' };
const pull = (number: number, over: object) => ({ number, title: `Pull ${number}`, head: String(number).repeat(40), base: 'b'.repeat(40), diff: '', createdAt: '2026-03-04T05:06:07Z', ...over });

describe.skipIf(why !== undefined)(`Rust front chat context${why ? ` [skipped: ${why}]` : ''}`, () => {
    let github: FakeGitHub;
    let dataDir: string;
    let front: RustFront | undefined;

    const serve = async (owners: Record<string, string>) => {
        front = await startRustFront('127.0.0.1', { COC_TEST_GITHUB_API: github.url, ...owners }, false, dataDir);
        return createConnectTransport({ baseUrl: `${front.url}/rpc` });
    };

    /** Every chat each way it is read, once the pull requests' states are known. */
    async function read(transport: ReturnType<typeof createConnectTransport>) {
        const chats = createClient(ChatService, transport);
        await vi.waitFor(async () => {
            const { chat } = await chats.getChat({ id: 'queue_filed' });
            expect(chat?.pullRequests.map(pr => pr.state)).toEqual([PullRequestState.MERGED, PullRequestState.OPEN]);
        }, { timeout: 30_000, interval: 100 });
        const answers: Record<string, unknown> = {};
        for (const id of Object.keys(CHATS)) {
            for (const view of [ChatView.UNSPECIFIED, ChatView.RECORD]) {
                answers[`${id} ${ChatView[view]}`] = toJson(GetChatResponseSchema, await chats.getChat({ id, view }));
            }
        }
        for (const request of [{ repoId: REPO }, { allWorkspaces: true }, { allProjects: true, includeDone: true }]) {
            answers[JSON.stringify(request)] = toJson(ListChatsResponseSchema, await chats.listChats(request));
        }
        return answers;
    }

    beforeAll(async () => {
        github = await startFakeGitHub([pull(1, {}), pull(2, { state: 'closed', merged: true })]);
        dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-context-')));
        fs.writeFileSync(path.join(dataDir, 'config.yaml'), 'serve:\n  serverName: Lab\nfeatures:\n  chatPad: true\n  botManagedConversations: true\nskills:\n  autoUpdate: false\n  defaultSkills: []\n');
        fs.writeFileSync(path.join(dataDir, 'providers.json'), JSON.stringify({ providers: { github: { token: GITHUB_TOKEN } } }));
    }, 60_000);
    afterAll(async () => {
        await front?.close();
        await github?.close();
        fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('reads as it does with Node', async () => {
        const transport = await serve(NODE);
        const root = path.join(dataDir, 'app');
        fs.mkdirSync(root);
        const projects = createClient(ProjectService, transport);
        await projects.createRepo({ id: REPO, rootPath: root, name: REPO });
        const store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        try {
            await store.updateWorkspace(REPO, { remoteUrl: 'https://github.com/acme/app.git' });
            const db = store.getDatabase();
            const repos = [{ name: 'app', url: 'https://github.com/acme/app', path: root, readOnly: false }, { name: 'docs', url: 'https://github.com/acme/docs', path: root, readOnly: true }];
            const at = '2026-01-01T00:00:00.000Z';
            new DocumentCollection<object>(db, 'sandboxes').put('_server', 'sb1', {
                id: 'sb1', title: 'Box', status: 'ready', branch: 'coc/sb1', workspaceId: 'sandbox-sb1', rootPath: root, createdAt: at, updatedAt: at, repos,
            });
            for (const [id, workspace] of Object.entries(CHATS)) {await addChat(store, id, workspace, ended);}
            const bindings = new PullRequestChatBindingStore(db);
            bindings.bind('gh_acme_app', '1', 'filed');
            await new Promise(resolve => setTimeout(resolve, 5));
            bindings.bind('gh_acme_app', '2', 'filed');
            new ChatPadStore(db, dataDir).replacePad(REPO, 'plain', { rows: [{ key: 'Port', value: '4000' }], note: 'a note', expectedRevision: 0 });
        } finally {
            store.close();
        }
        const chats = createClient(ChatService, transport);
        const { folder } = await projects.createChatFolder({ scopeId: REPO, folder: { name: 'Kept' } });
        await chats.updateChat({ chat: { id: 'queue_filed', folderId: folder!.id }, updateMask: { paths: ['folder_id'] } });

        const withNode = await read(transport);
        await front!.kill();
        const withoutNode = await read(await serve({ ...everythingInRust(true), COC_SERVER_WITHOUT_NODE: '1' }));
        expect(withoutNode).toEqual(withNode);

        // What was compared is there.
        const chat = (id: string) => (withoutNode[`${id} UNSPECIFIED`] as { chat: object }).chat;
        expect(chat('plain')).toMatchObject({ runLocation: { machine: 'Lab' }, workRepoIds: [REPO], pad: { note: 'a note', rows: [{ key: 'Port', updatedBy: 'user' }] } });
        expect(chat('queue_filed')).toMatchObject({
            folderId: folder!.id, pullRequests: [{ number: 2, title: 'Pull 2' }, { number: 1, repoId: REPO, checks: 'CHECKS_STATE_PENDING' }],
        });
        expect(chat('boxed')).toMatchObject({ runLocation: { kind: 'RUN_LOCATION_KIND_SERVER_SANDBOX', branch: 'coc/sb1', sandboxState: 'SANDBOX_STATE_READY' }, workRepoIds: ['sandbox-sb1/app'] });
        expect(chat('closed')).toMatchObject({ runLocation: { sandboxId: 'sb2', sandboxState: 'SANDBOX_STATE_REMOVED' } });
    }, 120_000);
});
