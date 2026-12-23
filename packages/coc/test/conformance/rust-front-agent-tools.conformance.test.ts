/**
 * What an agent gets from CoC's tools with coc-server serving them
 * (`COC_STORE_OWNER_AGENT_TOOLS=server`) and with Node serving them: the same
 * list and the same answers, and a decision card it posts can be tapped.
 * The agent is a Freehand chat on coc-native's mock ACP agent.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { ChatService, ChatView, ProjectService, Role } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const MOCK = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/acp_turn/mock-agent.mjs');
const why = process.platform === 'win32' ? 'the fake freehand is a script, not an executable, on Windows' : rustFrontUnavailable();
/** What each owner answered, with ids and times taken out. */
const answered = new Map<string, unknown[]>();

describe.skipIf(why !== undefined).each(['node', 'server'])(`agent tools served by %s${why ? ` [skipped: ${why}]` : ''}`, owner => {
    let dir: string;
    let front: RustFront;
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
            .replace(/dec_\w+/g, '<decision>').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>'))]);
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
            'defaultProvider: freehand\nfreehand:\n  enabled: true\nskills:\n  autoUpdate: false\n  defaultSkills: []\n');
        const freehand = path.join(dir, 'freehand');
        fs.writeFileSync(freehand, `#!/bin/sh\n[ "$1" = models ] && echo mock-1 && exit\nexec "${process.execPath}" "${MOCK}" "$@"\n`, { mode: 0o755 });
        front = await startRustFront('127.0.0.1', {
            COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_AGENT_TOOLS: owner,
            COC_FREEHAND_PATH: freehand, FREEHAND_HOME: path.join(dir, 'home'),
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
        // Node runs this one, whoever serves the tools.
        await call('list_projects', {});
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

    it.runIf(owner === 'server')('and both owners answer the same', () => {
        expect(answered.get('server')).toEqual(answered.get('node'));
    });
});
