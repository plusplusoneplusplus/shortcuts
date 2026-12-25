/**
 * Pull requests that agents open on a coc-server without a Node server
 * (`COC_SERVER_WITHOUT_NODE`), from a repo's folder and from a sandbox, and what
 * `system_one` is shown there of the chat's tool calls. The CLI is the fake one
 * of other tests, GitHub a small server, and `https://github.com/acme/app` a
 * local repo. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { ChatMode, ChatService, ProjectService, SandboxService } from '@plusplusoneplusplus/coc-api';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { GITHUB_TOKEN, startFakeGitHub, type FakeGitHub } from '../helpers/fake-github';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const REPO = 'ws-pulls';
const URL_APP = 'https://github.com/acme/app';
const ORIGIN = 'gh_acme_app';
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 30_000, interval: 100 });

describe.skipIf(why !== undefined)(`Pull requests of agents without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let front: RustFront;
    let github: FakeGitHub;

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
    const git = (folder: string, ...args: string[]) => execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, HOME: path.join(dir, 'home') } });
    const call = (tool: string, args: object) => `call tool ${tool} ${JSON.stringify(args)}`;
    /** Reply number `turn` of a chat, once its task has ended too. */
    const reply = (id: string, turn = 0) => until(() => {
        const replies = sql("SELECT content FROM conversation_turns WHERE process_id = ? AND role = 'assistant' AND streaming = 0 ORDER BY turn_index", id);
        const [chat] = sql('SELECT status, error FROM processes WHERE id = ?', id);
        const [task] = sql('SELECT status AS task FROM queue_tasks WHERE id = ?', id.replace('queue_', ''));
        expect({ ...chat, ...task, replies: replies.length }).toEqual({ status: 'completed', error: null, task: 'completed', replies: turn + 1 });
        return String(replies[turn].content);
    });
    /** What the tool said in that reply. */
    const said = async (id: string, turn = 0) => JSON.parse((await reply(id, turn)).replace('tool said: ', '')) as Record<string, unknown>;
    const bound = (pullRequest: string) => sql('SELECT workspace_id, task_id FROM pull_request_chat_bindings WHERE pr_id = ?', pullRequest);
    const chatOf = async (text: string) => (await client(ChatService).createChat({ repoId: REPO, text, mode: ChatMode.AUTOPILOT, title: 'Pulls', model: { provider: 'copilot' } })).chat!.id;
    /** Whether the chat says that GitHub refused it. */
    const marked = (id: string) => JSON.stringify(sql('SELECT * FROM processes WHERE id = ?', id)).replaceAll('\\', '').includes('"state":"open"');

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-pulls-')));
        const [home, remote, repo] = ['home', 'remote.git', 'repo'].map(name => path.join(dir, name));
        [home, remote, repo].forEach(folder => fs.mkdirSync(folder));
        const config = path.join(home, '.gitconfig');
        for (const [key, value] of [['user.name', 'T'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false'], [`url.${remote.replace(/\\/g, '/')}.insteadOf`, URL_APP]]) {
            execFileSync('git', ['config', '--file', config, key, value]);
        }
        git(remote, 'init', '-q', '--bare', '-b', 'main');
        git(repo, 'init', '-q', '-b', 'main');
        git(repo, 'remote', 'add', 'origin', URL_APP);
        git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
        git(repo, 'push', '-q', 'origin', 'main');
        git(repo, 'switch', '-q', '-c', 'topic');
        git(repo, 'commit', '-q', '--allow-empty', '-m', 'Topic');
        github = await startFakeGitHub([]);
        vi.stubEnv('COC_TEST_GITHUB_API', github.url);
        front = await startWithoutNode(dir, REPO, {}, 'copilot:\n  transformTransport: sdk\nsandboxes:\n  hostEnabled: true\n  prewarm: false\n  minFreeGb: 0\n');
        await client(ProjectService).createRepo({ id: REPO, rootPath: repo, name: 'app', remoteUrl: URL_APP });
    }, 120_000);

    afterAll(async () => {
        vi.unstubAllEnvs();
        await front?.close();
        await github?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it("opens one from the chat's repo once an account can, and binds it to the chat", async () => {
        const id = await chatOf(call('create_pull_request', { title: 'Topic' }));
        expect(await said(id)).toMatchObject({ success: false, code: 'not-logged-in' });
        fs.writeFileSync(path.join(dir, 'data/providers.json'), JSON.stringify({ providers: { github: { token: GITHUB_TOKEN } } }));

        const send = (text: string) => client(ChatService).sendMessage({ chatId: id, workspaceId: REPO, text });
        github.fail.set('/pulls', { status: 403, message: 'Resource not accessible by integration' });
        await send(call('create_pull_request', { title: 'Topic' }));
        expect(await said(id, 1)).toMatchObject({ success: false, code: 'not-authorized' });
        expect(marked(id)).toBe(true);
        expect(github.pulls).toEqual([]);

        github.fail.clear();
        await send(call('create_pull_request', { title: 'Topic', autoFix: true }));
        expect(await said(id, 2)).toMatchObject({ success: true, id: 1, existing: false, bound: true, autoFix: { enabled: true, scope: 'ci-and-conflicts' } });
        expect(marked(id)).toBe(false);
        const own = { workspace_id: ORIGIN, task_id: id.replace('queue_', '') };
        expect(bound('1')).toEqual([own]);

        // The tool does not take it over for another chat that finds it open and wants it watched.
        // (What follows that chat's turn binds it to the chat, as with Node.)
        const other = await chatOf(call('create_pull_request', { title: 'Topic', autoFix: true }));
        expect(await said(other)).toMatchObject({ success: true, id: 1, existing: true, bound: false, autoFix: { enabled: false } });

        // `system_one` is shown what the chat's tools said. (The CLI gives every CoC tool call the same id.)
        await send('use a tool');
        await reply(id, 3);
        const log = () => fs.readFileSync(path.join(dir, 'cli.log'), 'utf8');
        await send(call('system_one', { sources: [{ last: 1 }], questions: { open: { type: 'noul', instructions: 'Is it open?' } } }));
        const answer = await said(id, 4);
        expect(JSON.stringify(answer)).not.toContain('without Node');
        const asked = log().split('\n').filter(line => line.includes('Is it open?') && line.includes('session.send') && !line.includes('call tool'));
        expect(asked.length).toBeGreaterThan(0);
        expect(asked[0]).toContain('a\\\\nb');
    }, 120_000);

    it('opens one from the repo of a sandbox, which follows it', async () => {
        const sandboxes = client(SandboxService);
        const { sandbox } = await sandboxes.createSandbox({
            title: 'Pulls', requestId: 'pulls', repos: [{ url: URL_APP }], origin: { server: 'srv', project: 'p' },
            firstChat: { content: 'hello there', provider: 'copilot' },
        });
        const id = sandbox!.id;
        const chat = `queue_first-${id}`;
        await reply(chat);
        const folder = path.join(dir, 'data/sandboxes', id, 'app');
        git(folder, 'commit', '-q', '--allow-empty', '-m', 'From a sandbox');
        const send = (args: object) => client(ChatService).sendMessage({ chatId: chat, workspaceId: `sandbox-${id}`, text: call('create_pull_request', args) });
        await send({ title: 'From a sandbox', repository: 'other' });
        expect(await said(chat, 1)).toMatchObject({ success: false, code: 'invalid-repository', repositories: ['app'] });
        await send({ title: 'From a sandbox', repository: 'app' });
        const opened = await said(chat, 2);
        // Watched without being asked: it is a project's thread.
        expect(opened).toMatchObject({ success: true, existing: false, bound: true, autoFix: { requested: false, enabled: true } });
        expect(bound(String(opened.id))).toEqual([{ workspace_id: ORIGIN, task_id: chat.replace('queue_', '') }]);
        const { sandbox: now } = await sandboxes.getSandbox({ id });
        expect(now!.pullRequests).toMatchObject([{ repo: 'app', url: opened.url }]);
        await until(() => sandboxes.deleteSandbox({ id, force: true }));
    }, 120_000);
});
