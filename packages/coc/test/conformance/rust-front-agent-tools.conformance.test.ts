/**
 * What an agent gets from CoC's tools with coc-server serving them
 * (`COC_STORE_OWNER_AGENT_TOOLS=server`) and with Node serving them: the same
 * list and the same answers, and a decision card it posts can be tapped.
 * The agent is a Freehand chat on coc-native's mock ACP agent.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { AutomationService, ChatService, ChatView, ProjectService, Role } from '@plusplusoneplusplus/coc-api';
import { GITHUB_TOKEN, startFakeGitHub, type FakeGitHub } from '../helpers/fake-github';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const MOCK = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/acp_turn/mock-agent.mjs');
const why = process.platform === 'win32' ? 'the fake freehand is a script, not an executable, on Windows' : rustFrontUnavailable();
/** What each owner answered, with ids and times taken out. */
const answered = new Map<string, unknown[]>();

describe.skipIf(why !== undefined).each(['node', 'server'])(`agent tools served by %s${why ? ` [skipped: ${why}]` : ''}`, owner => {
    let dir: string;
    let front: RustFront;
    let github: FakeGitHub;
    let project: string;
    let chat: string;
    /** A chat for the agent to find. */
    let other: string;
    let turns = 0;

    const client = <T extends Parameters<typeof createClient>[0]>(service: T) =>
        createClient(service, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));
    const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 15_000, interval: 50 });
    const replies = async () => (await client(ChatService).listMessages({ chatId: chat, workspaceId: project, pageSize: 200 })).messages
        .filter(message => message.role === Role.ASSISTANT)
        .map(message => message.parts.map(part => part.kind.case === 'text' ? part.kind.value : '').join(''));
    /** The answer of the endpoint to what the agent asked in this turn. */
    const answer = async () => {
        turns++;
        // A call is answered as one server-sent event, a list as plain JSON.
        return until(async () => JSON.parse((await replies())[turns - 1].replace(/^[^{]*/, '')).result);
    };
    const ask = async (text: string) => {
        await client(ChatService).sendMessage({ chatId: chat, text, workspaceId: project });
        const result = await answer();
        answered.set(owner, [...answered.get(owner) ?? [], JSON.parse(JSON.stringify(result)
            .replaceAll(chat, '<chat>').replaceAll(other, '<other>').replaceAll(project, '<project>').replaceAll(dir, '<dir>')
            .replace(/dec_\w+/g, '<decision>').replace(/(cron|wakeup)_(?!none)[\w-]+/g, '<$1>').replace(/(triggerId\\+":\\+")[\w-]+/g, '$1<trigger>').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>'))]);
        return result as { isError?: boolean; content: { text: string }[]; tools: { name: string }[] };
    };
    const call = async (name: string, args: object) => {
        const { isError, content } = await ask(`COCTOOL ${name} ${JSON.stringify(args)}`);
        return { isError: isError === true, text: content[0].text };
    };

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-agent-tools-')));
        const data = path.join(dir, 'data');
        const repo = path.join(dir, 'repo');
        fs.mkdirSync(data);
        fs.mkdirSync(repo);
        fs.writeFileSync(path.join(data, 'config.yaml'),
            'defaultProvider: freehand\nfreehand:\n  enabled: true\nfeatures:\n  chatPad: true\nkusto:\n  enabled: true\nskills:\n  autoUpdate: false\n  defaultSkills: []\n');
        const freehand = path.join(dir, 'freehand');
        fs.writeFileSync(freehand, `#!/bin/sh\n[ "$1" = models ] && echo mock-1 && exit\nexec "${process.execPath}" "${MOCK}" "$@"\n`, { mode: 0o755 });
        github = await startFakeGitHub([]);
        front = await startRustFront('127.0.0.1', {
            COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_AGENT_TOOLS: owner,
            COC_STORE_OWNER_CHAT_TIMERS: owner, COC_STORE_OWNER_PR_WATCHES: owner,
            COC_TEST_GITHUB_API: github.url, COC_FREEHAND_PATH: freehand, FREEHAND_HOME: path.join(dir, 'home'),
        }, false, data);
        await client(ProjectService).createRepo({ id: 'ws-tools', rootPath: repo, name: 'tools' });
        project = (await client(ProjectService).createProject({ name: 'Tools', repoIds: ['ws-tools'] })).project!.id;
        other = (await client(ChatService).createChat({ repoId: 'ws-tools', text: 'striped horse', title: 'Zebra crossing', model: { provider: 'freehand' } })).chat!.id;
        await until(async () => expect((await client(ChatService).listMessages({ chatId: other, workspaceId: 'ws-tools' })).messages).toHaveLength(2));
        // The project's own chat, whose turns have the decision tools too.
        const created = await client(ChatService).createChat({ repoId: project, text: 'COCLIST', title: 'Tools', model: { provider: 'freehand' } });
        chat = created.chat!.id;
        expect((await answer()).tools.length).toBeGreaterThan(5);
    }, 180_000);
    afterAll(async () => {
        await front?.close();
        await github?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('answers the tools of the chat database and the ones that only check their input', async () => {
        const { tools } = await ask('COCLIST');
        const names = tools.map(tool => tool.name);
        expect(names).toEqual(expect.arrayContaining(['react', 'request_decision', 'close_decision', 'search_conversations', 'get_conversation', 'send_message']));

        expect((await call('react', { emoji: '👍' })).isError).toBe(false);
        await call('react', { emoji: 'not an emoji' });
        await call('update_checklist', { title: 'Paint', steps: [{ text: 'Buy paint', status: 'done' }, { text: 'Paint', status: 'pending' }] });
        await call('suggest_follow_ups', { suggestions: ['Buy more', 'Stop', 'Sell'] });
        expect((await call('search_conversations', { title: 'Zebra', workspaceId: 'ws-tools' })).text).toContain(other);
        expect((await call('search_conversations', { query: 'striped', workspaceId: 'ws-tools' })).text).toContain(other);
        expect((await call('get_conversation', { processId: other })).text).toContain('Echo: ');
        await call('get_conversation', { processId: 'no-such-chat' });
        // This chat's own earlier messages, without the one that asks.
        const earlier = JSON.parse((await call('search_conversations', { query: 'paint', in_this_chat: true })).text);
        expect(earlier.processId).toBe(chat);
        expect(earlier.results).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'user', snippet: expect.stringContaining('Buy paint') })]));
        expect(JSON.stringify(earlier.results)).not.toContain('in_this_chat');
        // Node runs this one, whoever serves the tools.
        await call('list_projects', {});
    }, 120_000);

    it('a fact the agent notes is in the pad of the chat', async () => {
        const pad = async () => (await client(ChatService).getChat({ id: chat })).chat!.pad;
        expect((await call('pad_set', { key: 'Incident', value: 'IcM 1' })).isError).toBe(false);
        await call('pad_set', { key: 'incident', value: 'IcM 2' });
        await call('pad_set', { key: 'Owner', value: 'Ann' });
        await call('pad_set', { key: 'k'.repeat(65), value: 'too long' });
        expect((await pad())?.rows.map(row => [row.key, row.value])).toEqual([['Incident', 'IcM 2'], ['Owner', 'Ann']]);
        await call('pad_set', { key: 'Owner', value: '' });
        expect((await pad())?.rows).toHaveLength(1);
    }, 120_000);

    it('a card the agent posts reaches the chat, and a tap or the agent settles it', async () => {
        const card = { question: 'Which color?', recommended: 0, options: [{ label: 'Red', consequence: 'It is red.' }, { label: 'Blue', consequence: 'It is blue.' }] };
        const decisions = async () => (await client(ChatService).getChat({ id: chat, workspaceId: project, view: ChatView.FULL })).chat!.detail!.decisions;

        const posted = await call('request_decision', card);
        const id = JSON.parse(posted.text).decision_id as string;
        expect((await decisions()).map(d => [d.id, d.question, d.state])).toEqual([[id, 'Which color?', 'open']]);
        await client(ChatService).answerQuestion({ chatId: chat, questionId: id, answer: 'Blue' });
        turns++;
        await until(async () => expect(await replies()).toHaveLength(turns));
        expect((await decisions())[0]).toMatchObject({ state: 'answered', chosen: 1, answeredBy: 'user' });
        await expect(client(ChatService).answerQuestion({ chatId: chat, questionId: id, answer: 'Red' })).rejects.toThrow(/answered/);

        const second = JSON.parse((await call('request_decision', card)).text).decision_id as string;
        await call('close_decision', { decision_id: second, chose: 0 });
        expect((await decisions())[1]).toMatchObject({ state: 'answered', chosen: 0, answeredBy: 'agent' });
        expect(front.log().includes('serving agents their tools here')).toBe(owner === 'server');
    }, 120_000);

    it('runs Kusto queries, and asks before a command', async () => {
        const on = { clusterUrl: 'https://c.kusto.windows.net', database: 'D' };
        const rows = 'mock: {"columns":[{"name":"n","type":"long"},{"name":"d","type":"dynamic"}],"rows":[[1,{"b":[2]}],[null,"é"]]}';
        const ran = JSON.parse((await call('execute_kusto_query', { ...on, query: rows })).text);
        expect(ran).toMatchObject({ rowCount: 2, truncated: false });
        await call('execute_kusto_query', { ...on, query: 'mock: error: no luck' });
        for (const input of [{ query: 'T' }, { ...on, query: ' ' }, { ...on, query: '.drop table T' }, { ...on, query: 'T', clusterUrl: 'https://example.com' }]) {
            await call('execute_kusto_query', input);
        }

        const canvas = async (input: object) => JSON.parse((await call('kusto_query', input)).text);
        const made = await canvas({ ...on, query: 'mock: big 60', canvasId: 'cases', title: 'Cases' });
        await canvas({ canvasId: made.canvasId ?? 'cases', query: 'mock: error: no luck' });
        await call('kusto_query', { query: 'T' });

        // A command runs only once the user approves it.
        const pending = async () => (await client(ChatService).getChat({ id: chat, workspaceId: project, view: ChatView.FULL })).chat!.pendingQuestion;
        for (const [reply, command] of [['deny', '.show tables'], ['approve-once', 'T | take 1']]) {
            const outcome = call('execute_kusto_command', { ...on, command });
            const question = await until(async () => { const open = await pending(); expect(open).toBeDefined(); return open!; });
            await client(ChatService).answerQuestion({ chatId: chat, questionId: question.id, answer: reply });
            await outcome;
        }
    }, 120_000);

    it('sets, lists and cancels the timers of its chat', async () => {
        const cron = async (args: object) => JSON.parse((await call('cron', args)).text);
        const every = { action: 'create', description: 'Look', interval: '5m', prompt: 'Check it' };
        const { cronId } = await cron(every);
        await cron({ ...every, interval: '1s' });
        await cron({ action: 'create' });
        expect(await cron({ action: 'list' })).toMatchObject({ total: 1, crons: [{ id: cronId, status: 'active' }] });
        // Stored for the chat, so its Automation tab shows it.
        const { automations } = await client(AutomationService).listAutomations({ repoId: project, chatId: chat });
        expect(automations.map(automation => automation.action?.prompt)).toEqual(['Check it']);
        expect(await cron({ action: 'cancel', cronId })).toMatchObject({ cancelled: true });
        expect(await cron({ action: 'cancel', cronId })).toMatchObject({ alreadyCancelled: true });
        await cron({ action: 'cancel', cronId: 'cron_none' });
        expect(await cron({ action: 'list', status: 'active' })).toMatchObject({ total: 0 });

        expect(JSON.parse((await call('scheduleWakeup', { prompt: 'Go on', delay: '1h' })).text)).toMatchObject({ scheduled: true });
        await call('scheduleWakeup', { prompt: 'Go on', delay: 'soon' });
    }, 120_000);

    it('opens a pull request from the repo of the chat, once an account can', async () => {
        const repo = path.join(dir, 'repo');
        const remote = path.join(dir, 'remote.git');
        const url = 'https://github.com/acme/app.git';
        // The same dates give both owners' commits, and the branches named by them, the same ids.
        const at = '2026-01-02T03:04:05Z';
        const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: at, GIT_AUTHOR_DATE: at } });
        git('init', '-q', '--bare', '-b', 'main', remote);
        git('init', '-q', '-b', 'main');
        for (const [key, value] of [['user.name', 'T'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false'], [`url.${remote}.insteadOf`, url]]) {
            git('config', key, value);
        }
        git('remote', 'add', 'origin', url);
        git('commit', '-q', '--allow-empty', '-m', 'base');
        git('push', '-q', 'origin', 'main');
        const create = async (args: object) => JSON.parse((await call('create_pull_request', args)).text);
        const query = async (args: object) => JSON.parse((await call('query_pull_request', { provider: 'github', repository: 'acme/app', ...args })).text);

        expect(await create({ title: 'T' })).toMatchObject({ success: false, code: 'not-logged-in' });
        expect(await query({})).toMatchObject({ success: false, code: 'credentials-missing' });
        fs.writeFileSync(path.join(front.dataDir, 'providers.json'), JSON.stringify({ providers: { github: { token: GITHUB_TOKEN } } }));
        expect(await create({ title: 'T' })).toMatchObject({ success: false, code: 'on-base-branch' });
        git('commit', '-q', '--allow-empty', '-m', 'Add it');
        expect(await create({ title: 'Add it', body: 'Why', commits: 'HEAD', draft: true })).toMatchObject({ success: true, id: 1, existing: false, bound: true, autoFix: { enabled: true, scope: 'ci-and-conflicts' } });
        git('switch', '-q', '-c', 'topic');
        expect(await create({ title: 'Topic' })).toMatchObject({ id: 2, branch: 'topic', existing: false });
        expect(await create({ title: 'Topic', autoFix: false })).toMatchObject({ id: 2, existing: true });
        expect(await query({ author: 'me' })).toMatchObject({ items: [{ id: 1, ci: { state: 'pending' } }, { id: 2 }], filters: { resolvedAuthor: 'me' } });
        const first = await query({ status: 'all', ci: 'pending', limit: 1 });
        expect(await query({ status: 'all', ci: 'pending', limit: 1, cursor: first.nextCursor })).toMatchObject({ items: [{ id: 2 }] });
        expect(await query({ ids: [2, 99, 1] })).toMatchObject({ results: [{ pullRequest: { reviews: [{ vote: 'approved' }, { vote: 'rejected' }] } }, { error: { code: 'not-found' } }, { ok: true }] });
        expect(await query({ repository: 'acme/none' })).toMatchObject({ code: 'repository-not-found' });
        expect(await query({ limit: 0 })).toMatchObject({ code: 'invalid-input' });
        github.fail.set('/graphql', { status: 502, message: 'Bad gateway' });
        expect(await query({})).toMatchObject({ code: 'provider-unavailable' });
        github.fail.set('/pulls', { status: 403, message: 'Resource not accessible by integration' });
        expect(await create({ title: 'Topic' })).toMatchObject({ success: false, code: 'not-authorized' });
        answered.set(owner, [...answered.get(owner) ?? [], github.takeRequests().filter(request => /^(GET|POST) \/repos\/acme\/app\/pulls[? ]/.test(request))]);
    }, 120_000);

    it.runIf(owner === 'server')('and both owners answer the same', () => {
        expect(answered.get('server')).toEqual(answered.get('node'));
    });
});
