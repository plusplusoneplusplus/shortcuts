/**
 * What an agent gets from CoC's tools with coc-server serving them
 * (`COC_STORE_OWNER_AGENT_TOOLS=server`) and with Node serving them: the same
 * list and the same answers, and a decision card it posts can be tapped.
 * The agent is a Freehand chat on coc-native's mock ACP agent.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { AutomationService, ChatService, ChatState, ChatView, CommentService, decodeCommentId, FileService, ProjectService, Role, RootKind, type Message } from '@plusplusoneplusplus/coc-api';
import { findChromium } from '@plusplusoneplusplus/coc-native';
import { GITHUB_TOKEN, startFakeGitHub, type FakeGitHub } from '../helpers/fake-github';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const MOCK = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/acp_turn/mock-agent.mjs');
const why = process.platform === 'win32' ? 'the fake freehand is a script, not an executable, on Windows' : rustFrontUnavailable();
const chromium = (() => { try { return findChromium(); } catch { return undefined; } })();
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
    /** Ids made along the way, and what the comparison calls them. */
    let made: [id: string, name: string][] = [];

    const client = <T extends Parameters<typeof createClient>[0]>(service: T) =>
        createClient(service, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));
    const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 15_000, interval: 50 });
    const said = (message: Message) => message.parts.map(part => part.kind.case === 'text' ? part.kind.value : '').join('');
    /** The finished replies, each with the message before it. */
    const replies = async () => {
        const messages: Message[] = [];
        let pageToken = '';
        do {
            const page = await client(ChatService).listMessages({ chatId: chat, workspaceId: project, pageSize: 200, pageToken });
            messages.unshift(...page.messages);
            pageToken = page.nextPageToken;
        } while (pageToken);
        return messages.flatMap((message, at) => message.role === Role.ASSISTANT && !message.streaming
            ? [{ id: message.id, text: said(message), to: at > 0 ? said(messages[at - 1]) : '' }] : []);
    };
    /** The reply that `act` brings, to `text` if given. */
    const replyTo = async (act: () => Promise<unknown>, text?: string) => {
        const before = new Set((await replies()).map(reply => reply.id));
        await act();
        return until(async () => {
            const reply = (await replies()).find(({ id, to }) => !before.has(id) && (text === undefined || to === text));
            expect(reply, `a reply to ${text}`).toBeDefined();
            return reply!.text;
        });
    };
    /** What the endpoint answered: a call as one server-sent event, a list as plain JSON. */
    const answerIn = (reply: string) => JSON.parse(reply.replace(/^[^{]*/, '')).result;
    /** The answer in the reply that opens a new chat. */
    const firstAnswer = async () =>
        answerIn(await until(async () => { const all = await replies(); expect(all).toHaveLength(1); return all[0].text; }));
    const send = async (text: string) =>
        answerIn(await replyTo(() => client(ChatService).sendMessage({ chatId: chat, text, workspaceId: project }), text));
    const ask = async (text: string) => {
        const result = await send(text);
        answered.set(owner, [...answered.get(owner) ?? [], JSON.parse(made.reduce((text, [id, name]) => text.replaceAll(id, name), JSON.stringify(result))
            .replaceAll(chat, '<chat>').replaceAll(other, '<other>').replaceAll(project, '<project>').replaceAll(dir, '<dir>')
            .replace(/dec_\w+/g, '<decision>').replace(/\b(plan|dot-png|counter)-[0-9a-f]{6}\b/g, '<$1>').replace(/(cron|wakeup)_(?!none)[\w-]+/g, '<$1>').replace(/(triggerId\\+":\\+")[\w-]+/g, '$1<trigger>').replace(/127\.0\.0\.1:\d+/g, '<port>').replace(/\d{8}-\d{6}-\d+/g, '<shot>').replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '<uuid>').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>'))]);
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
        for (const extension of ['counter', 'session-tools']) {
            const folder = path.join(repo, '.github', 'extensions', extension);
            fs.mkdirSync(folder, { recursive: true });
            fs.copyFileSync(path.resolve('test/fixtures/canvas-extensions', extension === 'counter' ? 'minimal' : extension, 'extension.mjs'), path.join(folder, 'extension.mjs'));
        }
        fs.writeFileSync(path.join(data, 'config.yaml'),
            'defaultProvider: freehand\nfreehand:\n  enabled: true\nfeatures:\n  chatPad: true\nkusto:\n  enabled: true\ncanvasExtensions:\n  enabled: true\nbrowserControl:\n  enabled: true\nskills:\n  autoUpdate: false\n  defaultSkills: []\n');
        const freehand = path.join(dir, 'freehand');
        fs.writeFileSync(freehand, `#!/bin/sh\n[ "$1" = models ] && echo mock-1 && exit\nexec "${process.execPath}" "${MOCK}" "$@"\n`, { mode: 0o755 });
        // A container can't run Chromium's sandbox.
        fs.writeFileSync(path.join(dir, 'chromium'), `#!/bin/sh\nexec '${chromium}' --no-sandbox --no-proxy-server "$@"\n`, { mode: 0o755 });
        github = await startFakeGitHub([]);
        front = await startRustFront('127.0.0.1', {
            COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_AGENT_TOOLS: owner, COC_STORE_OWNER_CANVAS_EXTENSIONS: owner,
            COC_STORE_OWNER_PAGE_SOCKETS: owner, COC_STORE_OWNER_SERVER_BROWSER: owner, COC_BROWSER_PATH: path.join(dir, 'chromium'),
            COC_STORE_OWNER_CHAT_TIMERS: owner, COC_STORE_OWNER_PR_WATCHES: 'server', COC_STORE_OWNER_COMMENTS: 'server',
            COC_TEST_GITHUB_API: github.url, COC_FREEHAND_PATH: freehand, FREEHAND_HOME: path.join(dir, 'home'),
        }, false, data);
        await client(ProjectService).createRepo({ id: 'ws-tools', rootPath: repo, name: 'tools' });
        project = (await client(ProjectService).createProject({ name: 'Tools', repoIds: ['ws-tools'] })).project!.id;
        other = (await client(ChatService).createChat({ repoId: 'ws-tools', text: 'striped horse', title: 'Zebra crossing', model: { provider: 'freehand' } })).chat!.id;
        await until(async () => expect((await client(ChatService).listMessages({ chatId: other, workspaceId: 'ws-tools' })).messages).toHaveLength(2));
        // The project's own chat, whose turns have the decision tools too.
        const created = await client(ChatService).createChat({ repoId: project, text: 'COCLIST', title: 'Tools', model: { provider: 'freehand' } });
        chat = created.chat!.id;
        expect((await firstAnswer()).tools.length).toBeGreaterThan(5);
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
    }, 120_000);

    it('writes, changes and reads artifacts, and answers their comments', async () => {
        const json = async (name: string, args: object) => JSON.parse((await call(name, args)).text);
        const write = await call('write_artifact', { title: 'Plan', content: '# Plan\n\nOne é' });
        const { artifactId, revision } = JSON.parse(write.text);
        await call('read_artifact', { artifactId });
        await call('write_artifact', { artifactId, edits: [{ oldText: 'One', newText: 'Two' }], expectedRevision: revision });
        await call('write_artifact', { artifactId, content: 'late', expectedRevision: revision });
        await call('write_artifact', { artifactId, edits: [{ oldText: 'absent', newText: 'x' }] });
        await call('write_artifact', { artifactId: 'none', title: 'x' });
        const { files } = await client(FileService).listFiles({ root: { kind: RootKind.ARTIFACTS, name: chat } });
        expect(files.map(file => file.name)).toContain('Plan');

        const target = { projectId: project, kind: 'artifact', key: artifactId };
        const comment = decodeCommentId((await client(CommentService).createComment({ target, data: { selectedText: 'Two', comment: 'Why two?' } })).comment!.id)!.commentId;
        made.push([comment, '<comment>']);
        expect((await json('read_artifact', { artifactId })).comments).toEqual([expect.objectContaining({ comment: 'Why two?' })]);
        await call('reply_artifact_comment', { artifactId, commentId: comment, text: 'It is even.', resolve: true });
        await call('reply_artifact_comment', { artifactId, commentId: 'none', text: 'Hm' });
        const { comments } = await client(CommentService).listComments({ target });
        expect(comments).toMatchObject([{ data: { status: 'resolved' }, replies: [{ text: 'It is even.' }] }]);
        expect((await json('read_artifact', { artifactId })).comments).toBeUndefined();

        // A file of the project's repo, but not one from anywhere on this machine.
        const image = path.join(dir, 'repo', 'dot.png');
        fs.writeFileSync(image, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0]));
        const picture = await json('save_artifact_file', { sourcePath: image });
        expect(picture).toMatchObject({ kind: 'image', title: 'dot.png' });
        expect(await json('read_artifact', { artifactId: picture.artifactId })).toMatchObject({ byteSize: 6 });
        await call('save_artifact_file', { artifactId: picture.artifactId, sourcePath: image, title: 'Dot' });
        await call('save_artifact_file', { sourcePath: path.join(dir, 'repo', 'gone.png') });
        expect(await json('save_artifact_file', { sourcePath: path.join(path.parse(dir).root, 'etc', 'dot.svg') })).toMatchObject({ success: false });
        await call('read_canvas', { canvasId: artifactId });
        await call('read_canvas', { canvasId: 'none' });
    }, 120_000);

    it('opens canvases of extensions, and runs the tools that extensions bring', async () => {
        const json = async (name: string, args: object) => JSON.parse((await call(name, args)).text);
        const [{ id }] = (await json('list_canvas_capabilities', {})).canvases;
        const args = { action: 'open', canvasId: id, input: { count: 5 } };
        const opened = await json('manage_canvas', { ...args, instanceId: 'one' });
        expect(opened).toMatchObject({ success: true, reused: false, url: expect.stringContaining('http://127.0.0.1:') });
        expect(await json('invoke_canvas_action', { instanceId: 'one', actionName: 'increment' })).toEqual({ success: true, result: 6 });
        expect((await call('invoke_canvas_action', { instanceId: 'one', actionName: 'error' })).text).toContain('Counter failed');
        expect(await json('manage_canvas', { action: 'close', instanceId: 'one' })).toEqual({ success: true, instanceId: 'one' });
        const published = await json('extension_canvas', { sourcePath: path.resolve('test/fixtures/canvas-extensions/minimal/extension.mjs'), declaredCanvasId: 'counter' });
        expect(published).toMatchObject({ success: false });
        expect((await call('echo_tool', { text: 'hi' })).text).toContain('echo:hi');
        await call('fail_tool', {});
    }, 120_000);

    it('drives the browser of the open desktop window, and of nobody once the turn is stopped', async () => {
        expect((await call('browser', { action: 'tabs' })).text).toContain('No CoC desktop window is open');
        const window = new WebSocket(`${front.url.replace('http', 'ws')}/ws`, { origin: front.url });
        const got: { type: string; request?: { id: string; command: { action: string } }; id?: string }[] = [];
        const main = { id: 'f-one', origin: 'https://a.test', name: '', document: 'd-one', status: 'ready', depth: 0 };
        const shown = { tab: 't1', title: 'Shop', url: 'https://a.test/', frame: 'f-one', document: 'd-one', frames: [main] };
        const button = { ref: 'e1', role: 'button', name: 'Buy', depth: 0, frame: 'f-one' };
        try {
            window.on('message', data => {
                const message = JSON.parse(String(data)) as typeof got[number];
                got.push(message);
                const action = message.request?.command.action;
                const result = action === 'tabs' ? { ...shown, tabs: [{ id: 't1', title: 'Shop', url: 'https://a.test/', engine: 'electron' }] }
                    : action === 'screenshot' ? { ...shown, image: { mimeType: 'image/jpeg', data: '/9j/4A==' } }
                    : { ...shown, elements: action === 'click' ? [button, { ...button, ref: 'e2', name: 'Pay' }] : [button] };
                if (action && action !== 'wait') {window.send(JSON.stringify({ type: 'browser-command-result', reply: { id: message.request!.id, ok: true, result } }));}
            });
            await new Promise((resolve, reject) => { window.once('open', resolve); window.once('error', reject); });
            window.send(JSON.stringify({ type: 'browser-capability', workspaceId: project, focused: true, humanTakeoverSupported: true }));
            window.send(JSON.stringify({ type: 'ping' }));
            await until(() => expect(got.map(message => message.type)).toContain('pong'));
            expect((await call('browser', { action: 'tabs' })).text).toContain('t1');
            expect((await call('browser', { action: 'select', tab: 't1' })).text).toContain('Buy');
            // What the last command showed is known in the next turn.
            expect((await call('browser', { action: 'click', ref: 'e1' })).text).toContain('Pay');
            const shot = (await call('browser', { action: 'screenshot' })).text;
            expect(fs.readFileSync(/<(.*browser-screenshots.*\.jpg)>/.exec(shot)![1]).toString('base64')).toBe('/9j/4A==');
            await call('browser', { action: 'request_human' });
            await call('browser', { action: 'dance' });

            await client(ChatService).sendMessage({ chatId: chat, text: 'COCTOOL browser {"action":"wait","ms":1000}', workspaceId: project });
            const waiting = await until(() => { const sent = got.find(message => message.request?.command.action === 'wait'); expect(sent).toBeDefined(); return sent!; });
            await client(ChatService).stopChat({ id: chat, workspaceId: project });
            await until(() => expect(got).toContainEqual({ type: 'browser-command-cancel', id: waiting.request!.id }));
            await until(async () => expect((await client(ChatService).getChat({ id: chat, workspaceId: project })).chat!.state).not.toBe(ChatState.WORKING));
        } finally {
            window.close();
        }
    }, 120_000);

    it.skipIf(!chromium)("drives the server's own browser", async () => {
        const site = http.createServer((request, response) => {
            response.setHeader('content-type', 'text/html');
            response.end(request.url === '/' ? '<title>Shop</title><button onclick="this.textContent=\'Bought\'">Buy</button>' : '<title>Other</title>');
        });
        await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve));
        const { port } = site.address() as AddressInfo;
        try {
            const configure = async (values: Record<string, boolean>) => {
                const response = await fetch(`${front.url}/rpc/coc.v1.SettingService/UpdateSettings`, {
                    method: 'POST', headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ scope: { kind: 'SETTING_SCOPE_KIND_SERVER' }, values }),
                });
                expect(response.status).toBe(200);
            };
            const serverBrowser = (on: boolean) => configure({ 'browserControl.serverBrowserEnabled': on });
            await serverBrowser(true);
            const opened = (await call('browser', { action: 'open', url: `http://127.0.0.1:${port}/` })).text;
            expect(opened).toContain('Buy');
            const [ref] = /e\d+(?= button)/.exec(opened)!;
            expect((await call('browser', { action: 'click', ref })).text).toContain('Bought');
            const shot = (await call('browser', { action: 'screenshot', format: 'png' })).text;
            expect(fs.readFileSync(/<(.*browser-screenshots.*\.png)>/.exec(shot)![1]).subarray(1, 4).toString()).toBe('PNG');
            expect((await call('browser', { action: 'open', url: 'https://example.com/' })).isError).toBe(true);
            await call('browser', { action: 'request_human' });
            await call('browser', { action: 'select', tab: 'none' });
            if (owner === 'server') {
                fs.writeFileSync(path.join(dir, 'app.js'), "require('http').createServer((_, response) => response.setHeader('content-type', 'text/html').end('<title>App</title><button>Go</button>')).listen(process.env.PORT)");
                await configure({ 'browserControl.appPreviewEnabled': true });
                const app = JSON.parse((await call('app_preview', { action: 'start', command: `node "${path.join(dir, 'app.js')}"` })).text);
                expect(app).toMatchObject({ status: 'running', url: expect.stringContaining('http://localhost:') });
                expect((await call('browser', { action: 'select', tab: app.tab })).text).toContain('Go');
                expect(JSON.parse((await call('app_preview', { action: 'stop' })).text).status).toBe('stopped');
                await configure({ 'browserControl.appPreviewEnabled': false });
                // Node runs no apps to compare these with.
                answered.get(owner)!.splice(-3);
            }
            await serverBrowser(false);
            expect((await call('browser', { action: 'tabs' })).text).toContain('No CoC desktop window is open');
        } finally {
            site.closeAllConnections();
            site.close();
        }
    }, 180_000);

    it('answers a comment on a web page', async () => {
        const target = { projectId: project, kind: 'page', key: chat };
        const page = { url: 'https://example.com/', title: 'Page', viewport: { width: 100, height: 100, devicePixelRatio: 1 } };
        const data = { comment: 'Too small', selection: { kind: 'area', rect: { x: 1, y: 1, width: 5, height: 5 }, page } };
        const comment = decodeCommentId((await client(CommentService).createComment({ target, data })).comment!.id)!.commentId;
        made.push([comment, '<page comment>']);
        expect(JSON.parse((await call('reply_page_comment', { commentId: comment, text: 'Made it larger.', fixed: true })).text)).toMatchObject({ success: true, fixed: true });
        await call('reply_page_comment', { commentId: 'none', text: 'Hm' });
        expect((await client(CommentService).listComments({ target })).comments).toMatchObject([{ data: { status: 'fixed' }, replies: [{ text: 'Made it larger.' }] }]);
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
        await replyTo(() => client(ChatService).answerQuestion({ chatId: chat, questionId: id, answer: 'Blue' }));
        expect((await decisions())[0]).toMatchObject({ state: 'answered', chosen: 1, answeredBy: 'user' });
        await expect(client(ChatService).answerQuestion({ chatId: chat, questionId: id, answer: 'Red' })).rejects.toThrow(/answered/);

        const second = JSON.parse((await call('request_decision', card)).text).decision_id as string;
        await call('close_decision', { decision_id: second, chose: 0 });
        expect((await decisions())[1]).toMatchObject({ state: 'answered', chosen: 0, answeredBy: 'agent' });
        expect(front.log().includes('serving agents their tools here')).toBe(owner === 'server');
    }, 120_000);

    it('questions the agent asks reach the chat, and the user or the agent answers them', async () => {
        const open = async () => (await client(ChatService).getChat({ id: chat, workspaceId: project, view: ChatView.FULL })).chat!.pendingQuestions;
        const color = { question: 'Which color?', type: 'select', options: [{ value: 'red', label: 'Red' }, { value: 'blue', label: 'Blue' }] };
        const ask = async (...questions: object[]) => {
            const already = (await open()).length;
            const result = await send(`COCTOOL ask_user ${JSON.stringify({ questions })}`);
            const posted = (await open()).slice(already);
            const { batchId, questionIds } = JSON.parse(result.content[0].text) as { batchId: string; questionIds: string[] };
            made.push([batchId, `<batch ${made.length}>`], ...questionIds.map((id, at): [string, string] => [id, `<question ${made.length + at}>`]));
            expect(posted.map(question => question.id)).toEqual(questionIds);
            return questionIds;
        };

        const [tapped] = await ask(color);
        await replyTo(() => client(ChatService).answerQuestion({ chatId: chat, questionId: tapped, answer: 'blue' }));
        expect(await open()).toEqual([]);

        const [said, left] = await ask(color, { question: 'Why?', type: 'text' });
        const closed = await call('ask_user', { close: [{ questionId: said, answer: 'red' }, { questionId: 'gone' }] });
        expect(JSON.parse(closed.text)).toMatchObject({ status: 'closed', closed: [{ questionId: said }], notFound: ['gone'] });
        expect((await open()).map(question => question.id)).toEqual([left]);
        await call('ask_user', { close: [{ questionId: left, answer: 'It is warm' }] });
        expect(await open()).toEqual([]);
        expect((await call('ask_user', { questions: [] })).isError).toBe(true);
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

    it('lists the projects and threads, and changes what the project keeps about them', async () => {
        const json = async (name: string, args: object) => JSON.parse((await call(name, args)).text);
        const saved = async () => (await client(ProjectService).getProject({ id: project })).project!;
        made.push([chat, '<first chat>']);
        // From here on the agent is the one of the project's own chat, which has the tools for its threads.
        chat = (await client(ChatService).createChat({ projectId: project, text: 'COCLIST', title: 'Main', model: { provider: 'freehand' } })).chat!.id;
        expect((await firstAnswer()).tools.map((tool: { name: string }) => tool.name)).toContain('project_threads');
        const thread = (await client(ChatService).createChat({ repoId: project, text: 'grey horse', title: 'Donkey', model: { provider: 'freehand' } })).chat!.id;
        made.push([thread, '<thread>']);
        await until(async () => expect((await client(ChatService).listMessages({ chatId: thread, workspaceId: project })).messages).toHaveLength(2));
        const far = (await client(ProjectService).createProject({ name: 'Far', repoIds: [] })).project!.id;

        expect((await json('list_projects', {})).projects).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: project, orchestrator: chat, current: true }), expect.objectContaining({ id: far }),
        ]));
        expect((await json('project_threads', {})).threads).toEqual(expect.arrayContaining([expect.objectContaining({ processId: thread, title: 'Donkey', resolved: false })]));
        expect(await json('project_threads', { project: far })).toMatchObject({ threads: [], resolvedCount: 0 });
        await call('project_threads', { project: 'group-none' });
        await call('project_threads', { project: 'ws-tools' });

        expect(await json('set_thread_reminder', { thread_id: thread, days: 2 })).toMatchObject({ threadId: thread });
        expect((await saved()).threadMarks[thread]).toMatchObject({ resolved: false, remindAt: expect.anything() });
        await call('set_thread_reminder', { thread_id: thread, days: 0 });
        expect((await saved()).threadMarks[thread].remindAt).toBeUndefined();
        await call('set_thread_resolved', { thread_id: thread });
        expect((await saved()).threadMarks[thread].resolved).toBe(true);
        await call('set_thread_reminder', { thread_id: thread, days: 2 });
        expect(await json('project_threads', { include_resolved: true })).toMatchObject({ resolved: expect.arrayContaining([expect.objectContaining({ processId: thread })]) });
        await call('set_thread_resolved', { thread_id: thread, resolved: false });

        expect(await json('update_project_instructions', { instructions: 'Be kind.' })).toMatchObject({ updated: true });
        expect((await saved()).instructions).toBe('Be kind.');
        expect(await json('update_project_instructions', { instructions: ' ' })).toMatchObject({ cleared: true, previous: 'Be kind.' });
        await call('update_project_instructions', { instructions: 'x'.repeat(200_000) });
        expect((await saved()).instructions).toBe('');
    }, 120_000);

    it.runIf(owner === 'server')('and both owners answer the same', () => {
        expect(answered.get('server')).toEqual(answered.get('node'));
    });
});
