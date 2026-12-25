/**
 * What the pages ask an AI model outside a chat, and the comments they send to a chat, on a coc-server
 * without a Node server (`COC_SERVER_WITHOUT_NODE`): Ask AI on a comment, "Resolve with AI", web page
 * comments, Quick Ask and prompt completion. That coc-server words them as Node does is compared in
 * `rust-front-comment-ai`, `rust-front-side-notes` and `rust-front-prompt-completion`.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const REPO = 'ws-own-questions-to-ai';
const PNG = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64')}`;

describe.skipIf(why !== undefined)(`Questions to an AI without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let front: RustFront;

    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    async function call(method: string, request: object = {}): Promise<any> {
        const answer = await fetch(`${front.url}/rpc/coc.v1.${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) });
        return answer.json();
    }
    const chatIsIdle = (id: string) => vi.waitFor(async () => expect((await call('ChatService/GetChat', { id })).chat.state).toBe('CHAT_STATE_IDLE'), { timeout: 30_000, interval: 100 });
    const newChat = async (text: string, model?: string): Promise<string> => {
        const { chat } = await call('ChatService/CreateChat', { repoId: REPO, text, model: { provider: 'copilot', model } });
        await chatIsIdle(chat.id);
        return chat.id;
    };
    /** What Copilot was sent, as text. The server warms up prompt completion in between, whenever it gets to it. */
    const sent = () => fs.readFileSync(path.join(dir, 'cli.log'), 'utf8').split('\n').filter(line => line.includes('"session.send"'));

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-own-questions-to-ai-')));
        fs.mkdirSync(path.join(dir, 'data'));
        fs.writeFileSync(path.join(dir, 'data/preferences.json'), JSON.stringify({ global: { promptAutocomplete: { enabled: true, ai: { model: 'fake-large' } } } }));
        front = await startWithoutNode(dir, REPO, {}, 'copilot:\n  transformTransport: sdk\n', { FAKE_COPILOT_LAST_LINE: '' });
        await call('ProjectService/CreateRepo', { id: REPO, rootPath: path.join(dir, 'repo'), name: 'Questions' });
    }, 120_000);

    afterAll(async () => {
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('answers a comment, and starts a chat that resolves comments', async () => {
        const target = { repoId: REPO, kind: 'file', key: 'plans/a.md' };
        const selection = { startLine: 1, startColumn: 1, endLine: 1, endColumn: 9 };
        const { comment } = await call('CommentService/CreateComment', { target, data: { filePath: 'plans/a.md', selection, selectedText: 'x', comment: 'Say it shorter' } });

        const asked = await call('CommentService/CreateComment', { parentId: comment.id, askAi: true, data: { question: 'What is it?' } });
        expect(asked.comment, JSON.stringify(asked)).toMatchObject({ isAi: true, text: asked.answer });
        expect(asked.answer).toBeTruthy();
        expect(sent().filter(line => line.includes('What is it?'))).toHaveLength(1);

        const { result } = await call('CommentService/ResolveComments', { target, data: { documentContent: '# Doc' } });
        await chatIsIdle(`queue_${result.taskId}`);
        const turns = sent().filter(line => line.includes('Document Revision Request'));
        expect(turns).toHaveLength(1);
        expect(turns[0]).toContain('Say it shorter');
    }, 60_000);

    it('sends the comments on a page to their chat once, with their picture', async () => {
        const id = await newChat('hello page', 'fake-large');
        const target = { repoId: REPO, kind: 'page', key: id };
        const page = { url: 'http://localhost:5173/', title: 'T', viewport: { width: 8, height: 6, devicePixelRatio: 1 } };
        await call('CommentService/CreateComment', { target, data: { comment: 'Wider please', selection: { kind: 'area', rect: { x: 1, y: 2, width: 3, height: 4 }, page }, image: PNG } });
        expect((await call('CommentService/ResolveComments', { target })).result).toEqual({ taskId: id, totalCount: 1 });
        await vi.waitFor(() => expect(sent().filter(line => line.includes('Wider please'))).toHaveLength(1), { timeout: 30_000, interval: 100 });
        expect(sent().find(line => line.includes('Wider please'))).toContain('"attachments"');
        await chatIsIdle(id);

        const gone = { ...target, key: 'no-chat' };
        await call('CommentService/CreateComment', { target: gone, data: { comment: 'x', selection: { kind: 'area', rect: { x: 1, y: 2, width: 3, height: 4 }, page } } });
        expect(await call('CommentService/ResolveComments', { target: gone })).toMatchObject({ code: 'not_found', message: 'Process not found' });
    }, 60_000);

    it('answers a quick question about a chat', async () => {
        const id = await newChat('hello note');
        const { message } = await call('ChatService/SendMessage', { chatId: id, workspaceId: REPO, text: 'What does it mean?', sideNote: { turnIndex: 1, anchor: { selectedText: 'you said' } } });
        expect(message).toMatchObject({ role: 'ROLE_SIDE_NOTE' });
        expect(sent().filter(line => line.includes('What does it mean?'))).toHaveLength(1);
    }, 60_000);

    it('completes a prompt, from history and with the default agent', async () => {
        await newChat('Fix the login page');
        expect(await call('ChatService/CompletePrompt', { prefix: 'Fix the l', mode: 'history' })).toMatchObject({ completion: 'ogin page', source: 'history' });
        expect(await call('ChatService/CompletePrompt', { prefix: 'Fix the lo complete: gin form', projectId: REPO })).toEqual({ completion: 'gin form', source: 'ai' });
    }, 60_000);
});
