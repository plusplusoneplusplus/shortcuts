/**
 * Chats and terminals whose agent CoC picks, and chats that do not exist, on a coc-server without a
 * Node server (`COC_SERVER_WITHOUT_NODE`). The choice is compared with the rule Node uses. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NativeDatabase, resolveAutoAgentProvider } from '@plusplusoneplusplus/coc-native';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const REPO = 'ws-own-choice';
const OFF = (name: string) => ({ enabled: false, available: false, reason: `${name} provider is disabled.` });
const rule = (provider: string, minimumRemainingPercent: number) => ({ provider, enabled: true, minimumRemainingPercent, weeklyGuard: { enabled: true, minimumRemainingPercent } });

/* eslint-disable @typescript-eslint/no-explicit-any */
describe.skipIf(why !== undefined)(`Choosing the agent without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    const dirs: string[] = [];
    const fronts: RustFront[] = [];

    async function call(front: RustFront, method: string, request: object = {}): Promise<{ status: number; body: any }> {
        const answer = await fetch(`${front.url}/rpc/coc.v1.${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) });
        return { status: answer.status, body: await answer.json() };
    }

    /** A server that picks by `auto`. */
    async function start(auto: object): Promise<RustFront> {
        const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-own-choice-')));
        dirs.push(dir);
        const config = `features:\n  autoAgentProviderRouting: true\nagentProviderRouting:\n  auto: ${JSON.stringify(auto)}\n`;
        // No display: no window opens on the computer that runs this.
        const front = await startWithoutNode(dir, REPO, {}, config, { DISPLAY: '', WAYLAND_DISPLAY: '' });
        fronts.push(front);
        await call(front, 'ProjectService/CreateRepo', { id: REPO, rootPath: path.join(dir, 'repo'), name: 'Choice' });
        return front;
    }

    /** The stored record of a new chat after its first turn. */
    async function chat(front: RustFront, request: object): Promise<any> {
        const { body } = await call(front, 'ChatService/CreateChat', { repoId: REPO, text: 'hello', ...request });
        const id = body.chat?.id;
        expect(id, JSON.stringify(body)).toBeTruthy();
        const read = () => {
            const db = new NativeDatabase(path.join(front.dataDir, 'processes.db'));
            try {
                return db.prepare('SELECT status, error, metadata FROM processes WHERE id = ?').get(id) as any;
            } finally {
                db.close();
            }
        };
        await vi.waitFor(() => expect(['completed', 'failed']).toContain(read().status), { timeout: 30_000, interval: 100 });
        const row = read();
        return { status: row.status, error: row.error, metadata: JSON.parse(row.metadata) };
    }

    const byUsage = { rules: [rule('codex', 10), rule('copilot', 10)], fallbackProvider: 'claude' };
    const byFallback = { rules: [rule('copilot', 100)], fallbackProvider: 'claude' };
    let usage: RustFront;
    let fallback: RustFront;

    beforeAll(async () => {
        [usage, fallback] = await Promise.all([start(byUsage), start(byFallback)]);
    }, 120_000);

    afterAll(async () => {
        await Promise.all(fronts.map(front => front.close()));
        for (const dir of dirs) {fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });}
    });

    it.each([['usage', byUsage, 'copilot'], ['fallback', byFallback, 'claude']])('starts a chat with the agent the rules pick: %s', async (which, auto, provider) => {
        const { status, error, metadata } = await chat(which === 'usage' ? usage : fallback, {});
        expect({ status, error, provider: metadata.provider }).toMatchObject({ status: 'completed', provider });
        // What the fake Copilot says of its plan.
        const none = { usageAllowedWithExhaustedQuota: true, overage: 0 };
        const quotaTypes = [
            { type: 'premium_interactions', isUnlimitedEntitlement: false, usedRequests: 30, entitlementRequests: 300, remainingPercentage: 0.9, ...none, resetDate: '2027-01-01T00:00:00Z' },
            { type: 'chat', isUnlimitedEntitlement: true, usedRequests: 0, entitlementRequests: 0, remainingPercentage: 1, ...none },
        ];
        const node = resolveAutoAgentProvider(auto as never, {
            providerAvailability: { copilot: { enabled: true, available: true }, claude: { enabled: true, available: true }, codex: OFF('Codex'), freehand: OFF('Freehand') },
            quotaData: { providers: [{ id: 'copilot', quotaTypes }, { id: 'claude', quotaTypes: [] }], lastUpdated: new Date().toISOString() } as never,
            quotaStale: false,
        });
        expect(metadata.autoProviderRouting).toEqual({ requested: true, ...JSON.parse(JSON.stringify(node)) });
    }, 60_000);

    it('fails a chat whose model the picked agent does not have', async () => {
        const { status, error } = await chat(fallback, { model: { model: 'gpt-6' } });
        expect({ status, error }).toEqual({ status: 'failed', error: "The model gpt-6 can't be used with Claude. Pick one of Claude's models, or leave the model out." });
    }, 60_000);

    // Elsewhere this opens a real window.
    it.runIf(process.platform === 'linux')('opens a terminal with it', async () => {
        const opened = await Promise.all([usage, fallback].map(front => call(front, 'ChatService/LaunchTerminal')));
        expect(opened.map(({ body }) => body.provider)).toEqual(['copilot', 'claude']);
    });

    it('says when there is no such chat', async () => {
        const id = 'queue_gone';
        const gone = { status: 404, body: { code: 'not_found', message: `chat ${id} not found` } };
        for (const [method, request] of [
            ['GetChat', { id }], ['GetChat', { id, view: 'CHAT_VIEW_FULL' }], ['GetChat', { id, includeQueueTask: true }],
            ['ListMessages', { chatId: id }], ['ListMessages', { chatId: id, full: true }],
            ['UpdateChat', { chat: { id, title: 'x' }, updateMask: 'title' }],
        ] as const) {
            expect(await call(usage, `ChatService/${method}`, request), `${method} ${JSON.stringify(request)}`).toEqual(gone);
        }
    });
});
