/**
 * Replies to messages between projects come back to the asking chat the same
 * way whoever brings them: coc-server (`COC_STORE_OWNER_PROJECT_REPLIES=server`)
 * or Node. Each server starts on messages an earlier run left: answered,
 * cancelled, lost, or still open. A third server also has coc-server tell the
 * messaging apps (`COC_STORE_OWNER_MESSAGING=server`), with none connected: Node
 * hands it the settled results while both still start. A fourth has coc-server
 * put the replies into the chats too (`COC_STORE_OWNER_CHAT_DELIVERY=server`),
 * and others like it are killed on the way: a few times, or at a given step.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SqliteProcessStore, type AIProcess, type ConversationTurn } from '@plusplusoneplusplus/forge';
import { delegatedReviewReceipt } from '@plusplusoneplusplus/coc-native';
import { DelegatedJobStore, type DelegatedJob } from '../../src/server/delegation/delegated-job-store';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const ALPHA = 'ws-alpha';

interface Side { front: RustFront; store: SqliteProcessStore; jobs: DelegatedJobStore; dataDir: string }

describe.skipIf(why !== undefined)(`Rust front project replies${why ? ` [skipped: ${why}]` : ''}`, () => {
    let sides: Side[] = [];

    /** `kills`: after how many ms each run is cut off, or by which query once it finds a row. */
    async function start(owners: Record<string, string>, kills: readonly (number | string)[] = []): Promise<Side> {
        const dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-replies-')));
        fs.writeFileSync(path.join(dataDir, 'config.yaml'), 'skills:\n  autoUpdate: false\n  defaultSkills: []\n');
        fs.writeFileSync(path.join(dataDir, 'server-identity.json'), JSON.stringify({ serverIdentity: '11111111-1111-4111-8111-111111111111' }));
        const store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        const jobs = new DelegatedJobStore(store.getDatabase(), dataDir);
        for (const name of ['alpha', 'beta']) {
            const rootPath = path.join(dataDir, name);
            fs.mkdirSync(rootPath);
            await store.registerWorkspace({ id: `ws-${name}`, name, rootPath });
        }
        const chat = (id: string, workspaceId: string, status: string, turns: [string, string, string?][]) => store.addProcess({
            id, type: 'chat', status, promptPreview: id, fullPrompt: id, startTime: new Date(), sdkSessionId: 'old',
            metadata: { type: 'chat', workspaceId, provider: 'claude' },
            conversationTurns: turns.map(([role, content, relayRequestId], turnIndex) => ({
                role, content, turnIndex, timestamp: new Date(), timeline: [], ...(relayRequestId ? { relayRequestId } : {}),
            } as ConversationTurn)),
        } as unknown as AIProcess);
        const message = (id: string, processId: string, asks = 'asks') => jobs.register({
            id, kind: 'project-message', title: 'Beta', parent: { workspaceId: ALPHA, processId: asks }, child: { workspaceId: 'ws-beta', processId, requestId: id },
        });
        // Two, since a chat holds its next messages after a turn that failed, as every turn does here.
        for (const id of ['asks', 'asks-too']) {await chat(id, ALPHA, 'completed', [['user', 'ask beta'], ['assistant', 'asked']]);}
        await chat('answers', 'ws-beta', 'completed', [
            ['user', 'Frozen?', 'answered'], ['assistant', 'Yes, until Friday.'],
            ['user', 'And then?', 'failed'], ['assistant', 'Error: no access to /secret'],
        ]);
        await chat('stopped', 'ws-beta', 'cancelled', [['user', 'Stop', 'cancelled'], ['assistant', 'I was ab']]);
        message('answered', 'answers');
        message('failed', 'answers', 'asks-too');
        message('cancelled', 'stopped');
        message('lost', 'answers');
        const serve = () => startRustFront('127.0.0.1', {
            COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_QUEUE: 'server', ...owners,
        }, false, dataDir);
        for (const when of kills) {
            const cutOff = await serve();
            if (typeof when === 'number') {await new Promise(resolve => setTimeout(resolve, when));}
            else {
                const step = store.getDatabase().prepare(when);
                await vi.waitFor(() => expect(step.get()).toBeDefined(), { timeout: 60_000, interval: 1 });
            }
            await cutOff.kill();
        }
        const front = await serve();
        return { front, store, jobs, dataDir };
    }

    beforeAll(async () => {
        const server = { COC_STORE_OWNER_PROJECT_REPLIES: 'server' };
        sides = await Promise.all([{ COC_STORE_OWNER_PROJECT_REPLIES: 'node' }, server, {
            ...server, COC_STORE_OWNER_AGENT_CATALOG: 'server', COC_STORE_OWNER_WHATSAPP: 'server',
            COC_STORE_OWNER_TEAMS_CONNECTION: 'server', COC_STORE_OWNER_SETTINGS: 'server', COC_STORE_OWNER_MESSAGING: 'server',
        }, { ...server, COC_STORE_OWNER_CHAT_DELIVERY: 'server' }].map(owners => start(owners)));
    }, 180_000);
    afterAll(async () => {
        for (const { front, store, dataDir } of sides) {
            store.close();
            await front.close();
            fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        }
    });

    /** What the ledger and the chats have, once every delivery is over. */
    const settled = async ({ store, jobs }: Side) => {
        const rows = () => jobs.list(ALPHA);
        await vi.waitFor(() => expect(rows().map(row => row.terminal?.delivery.state)).toEqual(
            rows().map(() => expect.stringMatching(/^(delivered|failed)$/))), { timeout: 60_000, interval: 100 });
        const turns = (await Promise.all(['asks', 'asks-too'].map(id => store.getProcess(id)))).flatMap(chat => chat!.conversationTurns!);
        const told = (job: DelegatedJob) => turns.filter(turn => turn.relayRequestId === delegatedReviewReceipt(job))
            .map(({ role, content, displayOnly }) => ({ role, content, displayOnly }));
        return rows().map(row => ({ id: row.id, terminal: row.terminal, told: told(row) }));
    };

    it('delivers each result once, follows its turn to the end, and says what was lost', async () => {
        const seen = await Promise.all(sides.map(settled));
        expect(seen[1]).toEqual(seen[0]);
        expect(seen[2]).toEqual(seen[0]);
        expect(seen[3]).toEqual(seen[0]);
        expect(sides[2].front.log()).not.toMatch(/messaging.*(fail|error)/i);
        const [answered, failed, cancelled, lost] = seen[0];
        expect(answered).toMatchObject({ terminal: { result: { outcome: 'completed', summary: 'Yes, until Friday.' } }, told: [{ role: 'user' }] });
        expect(answered.told[0].content).toContain('"summary":"Yes, until Friday."');
        expect(failed).toMatchObject({ terminal: { result: { outcome: 'failed', reason: 'This request could not be completed.' } }, told: [{ role: 'user' }] });
        expect(cancelled.told).toEqual([{ role: 'assistant', content: 'Delegated job "Beta" in "beta" was cancelled.', displayOnly: true }]);
        expect(lost).toMatchObject({ terminal: { delivery: { state: 'failed' } }, told: [] });
    }, 90_000);

    // The steps of a reply: it waits in its chat, has a task, and the task starts.
    it.each([
        { cutOff: 'a few times', kills: [0, 50, 100, 200, 400] },
        { cutOff: 'once a reply waits', kills: ["SELECT 1 FROM documents WHERE collection = 'chat-message-receipts'"] },
        { cutOff: 'once a reply has its task', kills: ["SELECT 1 FROM queue_tasks WHERE id LIKE 'pending-asks%'"] },
        { cutOff: 'once the turn of a reply starts', kills: ["SELECT 1 FROM queue_tasks WHERE id LIKE 'pending-asks%' AND started_at IS NOT NULL"] },
    ])('delivers each result once when the servers are killed $cutOff', async ({ kills }) => {
        const side = await start({ COC_STORE_OWNER_PROJECT_REPLIES: 'server', COC_STORE_OWNER_CHAT_DELIVERY: 'server' }, kills);
        sides.push(side);
        const told = Object.fromEntries((await settled(side)).map(row => [row.id, row.told.length]));
        expect(told).toEqual({ answered: 1, failed: 1, cancelled: 1, lost: 0 });
    }, 180_000);
});
