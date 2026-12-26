/**
 * A question the user asked before, long ago in the project's own chat, after
 * that part was compacted out of the model's context. A real server runs the
 * chat; the mock provider plays the orchestrator: it only knows what its turn
 * carries, and calls the tools it was given.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { ChatService, CompactState, createCocClient, createCocTransport, Role } from '@plusplusoneplusplus/coc-api';
import type { SendMessageOptions, Tool } from '../../src/agents';
import { createMockSDKService } from '../helpers/mock-sdk-service';
import { safeRmSync } from '../helpers/safe-rm';

const sdk = createMockSDKService();
vi.mock('../../src/agents', async importOriginal => ({
    ...await importOriginal<typeof import('../../src/agents')>(),
    sdkServiceRegistry: { getOrThrow: () => sdk.service, get: () => sdk.service, has: () => true },
}));

const { createExecutionServer } = await import('../../src/server/index');
const { createRepoGroup } = await import('../../src/server/workspaces/repo-group-workspace');

const QUESTION = 'Which region should we deploy the billing service to?';
const ANSWER = 'Deploy billing to Oslo, because the ledger database lives there.';
const FILLER_TURNS = 40;

let dir: string;
let server: Awaited<ReturnType<typeof createExecutionServer>>;
/** What the model was sent in the turn that asks again. */
let seen: string;
let guidance: string;
let search: Record<string, any>;
let read: Record<string, any>;

const parsed = (result: unknown) => typeof result === 'string' ? JSON.parse(result) : result as Record<string, any>;

async function play(options: SendMessageOptions) {
    const say = (response: string) => ({ success: true, response, sessionId: 'session-1' });
    if (options.prompt.includes(QUESTION)) return say(ANSWER);
    if (!options.prompt.includes('billing region again')) return say('Noted.');
    seen = options.prompt;
    guidance = JSON.stringify(options);
    const call = async (toolName: string, args: object) => parsed(await (options.tools as Tool<any>[])
        .find(tool => tool.name === toolName)!.handler!(args, { sessionId: 's', toolCallId: toolName, toolName, arguments: args }));
    search = await call('search_conversations', { query: 'billing region', in_this_chat: true });
    const at = search.results[0].turnIndex;
    read = await call('get_conversation', { processId: search.processId, fromTurn: at, toTurn: at + 1 });
    return say(`From earlier: ${read.transcript}`);
}

beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'own-chat-search-'));
    sdk.mockSendMessage.mockImplementation((options: unknown) => play(options as SendMessageOptions));
    sdk.mockCompactSession.mockResolvedValue({ success: true, messagesRemoved: 80, tokensRemoved: 90_000 });
    server = await createExecutionServer({ port: 0, host: '127.0.0.1', dataDir: dir, aiService: sdk.service });
});
afterAll(async () => {
    await server?.close();
    safeRmSync(dir);
});

it('finds an earlier answer of the project chat after it was compacted away', async () => {
    const chats = createCocClient(ChatService, createCocTransport({ baseUrl: server.url }));
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    await server.store.registerWorkspace({ id: 'ws-app', rootPath: repo, name: 'app' });
    const workspaceId = (await createRepoGroup(dir, server.store, { name: 'App', members: ['ws-app'] })).id;
    const chatId = (await chats.createChat({ repoId: workspaceId, text: QUESTION })).chat!.id;
    const replies = async () => (await chats.listMessages({ chatId, workspaceId, pageSize: 200 })).messages
        .filter(message => message.role === Role.ASSISTANT)
        .map(message => message.parts.map(part => part.kind.case === 'text' ? part.kind.value : '').join(''));
    const answered = (count: number) => vi.waitFor(async () => {
        const all = await replies();
        expect(all).toHaveLength(count);
        expect(all.at(-1)).not.toBe('');
        return all;
    }, { timeout: 15_000, interval: 20 });
    const send = async (text: string, count: number) => {
        await chats.sendMessage({ chatId, text, workspaceId });
        return answered(count);
    };

    await answered(1);
    for (let turn = 1; turn <= FILLER_TURNS; turn++) await send(`Status update ${turn}`, turn + 1);
    await vi.waitFor(async () => expect((await chats.compactChat({ chatId })).state).toBe(CompactState.COMPLETED), 10_000);
    const before = (await replies()).length;

    const all = await send('What did we say about the billing region again?', before + 1);

    expect(seen, 'the model no longer has the answer').not.toContain('Oslo');
    expect(guidance, 'the orchestrator is told to look').toContain('in_this_chat: true');
    expect(search).toMatchObject({ mode: 'this_chat', processId: chatId, total: 1 });
    expect(search.results).toEqual([expect.objectContaining({ turnIndex: 0, role: 'user', snippet: QUESTION })]);
    expect(read.returnedTurns).toBe(2);
    expect(all.at(-1)).toContain(ANSWER);
}, 120_000);
