/**
 * Where chats of sandboxes and projects run on a coc-server without a Node server
 * (`COC_SERVER_WITHOUT_NODE`): a sandbox that was put aside comes back for a message, with the plugins
 * and skills it came with, a project's repos are cloned before its chat runs or when asked, and a program starts
 * threads in sandboxes over `/mcp`. The CLI is the fake one of other tests and `https://github.com/o/app` is a local repo. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { ChatService, CheckoutState, ProjectService, SandboxService, SandboxState } from '@plusplusoneplusplus/coc-api';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const URL_APP = 'https://github.com/o/app';
const URL_ASKED = 'https://github.com/o/asked';
const URL_GONE = 'https://github.com/o/gone';
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 30_000, interval: 100 });
const text = (words: string) => ({ content: Buffer.from(words).toString('base64') });

describe.skipIf(why !== undefined)(`Where turns run without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let front: RustFront;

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
    const ended = (id: string) => until(() => {
        const [chat] = sql('SELECT status, error FROM processes WHERE id = ?', id);
        expect(chat).toEqual({ status: 'completed', error: null });
    });
    /** What the CLI was asked with `method`, oldest first. */
    const asked = (method: string) => fs.readFileSync(path.join(dir, 'cli.log'), 'utf8').split('\n').filter(Boolean)
        .map(line => JSON.parse(line) as { method?: string; params: Record<string, unknown> }).filter(line => line.method === method).map(line => line.params);

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-places-')));
        const work = path.join(dir, 'app');
        const git = (...args: string[]) => execFileSync('git', ['-C', work, ...args], { stdio: 'ignore' });
        fs.mkdirSync(work);
        git('init', '-q', '-b', 'main');
        fs.writeFileSync(path.join(work, 'README.md'), 'hello\n');
        git('add', '-A');
        git('-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'one');
        fs.mkdirSync(path.join(dir, 'home'));
        const config = path.join(dir, 'home/.gitconfig');
        const slashes = (file: string) => file.replace(/\\/g, '/');
        for (const url of [URL_APP, URL_ASKED]) {execFileSync('git', ['config', '--file', config, '--add', `url.${slashes(work)}.insteadOf`, url]);}
        execFileSync('git', ['config', '--file', config, `url.${slashes(path.join(dir, 'gone'))}.insteadOf`, URL_GONE]);
        front = await startWithoutNode(dir, 'ws', {}, 'plugins:\n  enabled: true\nsandboxes:\n  hostEnabled: true\n  prewarm: false\n  minFreeGb: 0\n');
    }, 120_000);

    afterAll(async () => {
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('a sandbox comes back for a message, with what it came with', async () => {
        const snapshot = {
            globalEnabled: true, globalDisabledSkills: ['off'],
            globalSkills: ['mine', 'off'].map(name => ({ name, files: [{ path: 'SKILL.md', ...text(`---\nname: ${name}\ndescription: ${name}\n---\n`) }] })),
            plugins: [{ id: 'example@market', source: { kind: 'files', files: [
                { path: '.claude-plugin/plugin.json', ...text('{"name":"example"}') },
                { path: 'skills/packed/SKILL.md', ...text('---\nname: packed\ndescription: packed\n---\n') },
            ] } }],
        };
        const sandboxes = client(SandboxService);
        const { sandbox } = await sandboxes.createSandbox({
            title: 'Places', requestId: 'places', repos: [{ url: URL_APP }], origin: { server: 'srv', project: 'p' }, firstChat: { content: 'hello there', provider: 'copilot' },
            pluginSnapshotJson: JSON.stringify(snapshot),
            projectExtensions: { mcpServersJson: '{}', skillsOff: ['packed'], skills: [{ name: 'ours', files: [{ path: 'SKILL.md', content: Buffer.from('---\nname: ours\ndescription: ours\n---\n') }] }] },
        });
        const id = sandbox!.id;
        const chat = `queue_first-${id}`;
        await until(() => expect(sql('SELECT id FROM processes WHERE id = ?', chat)).toHaveLength(1));
        await ended(chat);
        const session = asked('session.create').filter(({ workingDirectory }) => workingDirectory).at(-1)!;
        const root = path.join(dir, 'data/sandboxes', id);
        expect(String(session.workingDirectory)).toBe(root);
        const plugins = path.join(dir, `data/repos/sandbox-${id}/sandbox-plugins/prepared/plugins/0/example`);
        expect(session).toMatchObject({ pluginDirectories: [plugins], disabledSkills: ['off', 'packed'] });
        expect(fs.readdirSync((session.skillDirectories as string[])[0]).filter(name => !name.startsWith('.')).sort()).toEqual(['mine', 'ours']);

        await sandboxes.updateSandbox({ sandbox: { id, state: SandboxState.PARKED }, updateMask: { paths: ['state'] } });
        expect(fs.existsSync(path.join(root, 'app/README.md'))).toBe(false);
        await client(ChatService).sendMessage({ chatId: chat, workspaceId: `sandbox-${id}`, text: 'and again' });
        expect(fs.existsSync(path.join(root, 'app/README.md'))).toBe(true);
        await until(() => expect(sql('SELECT role FROM conversation_turns WHERE process_id = ? ORDER BY turn_index', chat).map(turn => turn.role)).toEqual(['user', 'assistant', 'user', 'assistant']));
        await ended(chat);
        expect(asked('session.resume').at(-1)).toMatchObject({ workingDirectory: root, pluginDirectories: [plugins] });
        expect((await sandboxes.getSandbox({ id })).sandbox?.state).toBe(SandboxState.READY);

        await until(() => sandboxes.deleteSandbox({ id, force: true }));
        await expect(client(ChatService).sendMessage({ chatId: chat, workspaceId: `sandbox-${id}`, text: 'too late' }))
            .rejects.toThrow("This thread's sandbox was closed. Start a new thread to continue.");
    }, 120_000);

    it("a project's repos are cloned before its chat runs", async () => {
        const projects = client(ProjectService);
        const id = 'group-places';
        const rootPath = path.join(dir, 'data/repos', id, 'workspace');
        fs.mkdirSync(rootPath, { recursive: true });
        fs.writeFileSync(path.join(dir, 'data/repos', id, 'group.json'), JSON.stringify({ name: 'Places', members: [], remoteRepos: [] }));
        await projects.createRepo({ id, rootPath, name: 'Places' });
        await projects.createContextItems({ projectId: id, repos: [{ url: URL_APP }, { url: URL_GONE }] });
        const { chat } = await client(ChatService).createChat({ repoId: id, text: 'hello project', model: { provider: 'copilot' } });
        await ended(chat!.id);
        const { items } = await projects.listContextItems({ projectId: id });
        expect(items.map(item => item.checkout)).toEqual([CheckoutState.MANAGED, CheckoutState.FAILED]);
        expect(items[1].checkoutError).not.toBe('');
        expect(fs.readFileSync(path.join(dir, 'data/clones/github.com/o/app/README.md'), 'utf8')).toBe('hello\n');
        expect(fs.existsSync(path.join(dir, 'data/clones/github.com/o/gone'))).toBe(false);
        // The agent hears of both.
        const prompt = asked('session.send').map(({ prompt }) => String(prompt)).find(text => text.startsWith('hello project'));
        expect(prompt).toContain(path.join(dir, 'data/clones/github.com/o/app'));
        expect(prompt).toMatch(/gone[^]*clone/i);
    }, 120_000);

    it("a project's repo is cloned when the user asks for it", async () => {
        const projects = client(ProjectService);
        const id = 'group-asked';
        const rootPath = path.join(dir, 'data/repos', id, 'workspace');
        fs.mkdirSync(rootPath, { recursive: true });
        fs.writeFileSync(path.join(dir, 'data/repos', id, 'group.json'), JSON.stringify({ name: 'Asked', members: [], remoteRepos: [] }));
        await projects.createRepo({ id, rootPath, name: 'Asked' });
        const { items } = await projects.createContextItems({ projectId: id, repos: [{ url: URL_ASKED }, { url: URL_GONE }] });
        const clone = (item: string) => projects.updateContextItem({ projectId: id, item: { id: item, checkout: CheckoutState.CLONING }, updateMask: { paths: ['checkout'] } });
        const states = async () => (await projects.listContextItems({ projectId: id })).items.map(item => item.checkout);
        expect((await clone(items[0].id)).items).toHaveLength(2);
        await until(async () => expect((await states())[0]).toBe(CheckoutState.MANAGED));
        const root = path.join(dir, 'data/clones/github.com/o/asked');
        expect(fs.readFileSync(path.join(root, 'README.md'), 'utf8')).toBe('hello\n');
        expect((await projects.listRepos({})).repos.map(repo => repo.rootPath)).toContain(root);

        await clone(items[1].id);
        await until(async () => expect(await states()).toEqual([CheckoutState.MANAGED, CheckoutState.FAILED]));
        // Nothing is left to clone of the first.
        await clone(items[0].id);
        expect((await states())[0]).toBe(CheckoutState.MANAGED);
    }, 60_000);

    it('a program starts threads in sandboxes over /mcp', async () => {
        const send = async (args: object) => {
            const response = await fetch(`${front.url}/mcp`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_message', arguments: { provider: 'copilot', ...args } } }),
            });
            const { result } = await response.json() as { result: { isError?: boolean; content: { text: string }[] } };
            return result.isError ? result.content[0].text : JSON.parse(result.content[0].text);
        };
        const first = await send({ content: 'hello box', repos: [{ url: URL_APP }], title: 'Box', requestId: 'box' });
        const id = String(first.sandbox.id);
        expect(first.sandbox).toMatchObject({ title: 'Box', repos: [{ url: URL_APP }], firstChat: { state: 'pending' } });
        await until(() => expect(sql('SELECT id FROM processes WHERE id = ?', `queue_first-${id}`)).toHaveLength(1));
        await ended(`queue_first-${id}`);
        // Asked again it is the same one.
        expect((await send({ content: 'hello box', repos: [{ url: URL_APP }], title: 'Box', requestId: 'box' })).sandbox.id).toBe(id);

        expect(await send({ content: 'hello', project: 'group-none' })).toContain("Project 'group-none' runs its chats in its folder");
        expect(await send({ content: 'hello', project: 'group-places' })).toContain("Project 'group-places' runs its chats in its folder");
        const thread = await send({ content: 'hello thread', project: 'group-places', server: 'local', repos: [{ url: URL_APP }], title: 'Thread' });
        expect(thread).toEqual({ threadId: expect.any(String), state: 'preparing' });
        const link = () => JSON.parse(String(sql("SELECT json FROM documents WHERE collection = 'remote-project-chats' AND id = ?", thread.threadId)[0].json)) as { state: string; processId: string };
        await until(() => expect(link().state).toBe('started'));
        await ended(link().processId);
    }, 120_000);
});
