/**
 * ServerService.ListTokenUsage / ListTurnPerformance over Connect, backed by
 * createStatsOps (fake process store, fake or real turn-performance store).
 */

import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { ServerService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import type { AIProcess } from '@plusplusoneplusplus/forge';
import type { TurnPerformanceEvent } from '@plusplusoneplusplus/coc-native';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerServerService } from '../../src/server/rpc/server-service';
import { createStatsOps } from '../../src/server/admin/stats-ops';
import type { TurnPerformanceStore } from '../../src/server/storage/turn-performance-store';

function makeTurnEvent(overrides: Partial<TurnPerformanceEvent> = {}): TurnPerformanceEvent {
    return {
        id: 'p1:0', processId: 'p1', turnIndex: 0, workspaceId: 'ws-1', provider: 'claude', model: 'claude-sonnet-5',
        effortTier: null, mode: 'autopilot', kind: 'chat',
        enqueuedAt: '2026-08-20T10:00:00.000Z', startedAt: '2026-08-20T10:00:01.000Z',
        firstOutputAt: '2026-08-20T10:00:03.000Z', endedAt: '2026-08-20T10:00:11.000Z',
        ttftMs: 2000, queueWaitMs: 1000, generationMs: 8000, wallMs: 10000,
        inputTokens: 100, outputTokens: 400, totalTokens: 500, tpsGeneration: 50, tpsWall: 40,
        status: 'completed',
        ...overrides,
    };
}

function processWithUsage(id: string, model: string, startTime: Date): AIProcess {
    return {
        id, type: 'clarification', status: 'completed', promptPreview: '', fullPrompt: '', startTime,
        metadata: { model },
        cumulativeTokenUsage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 10, cacheWriteTokens: 0, totalTokens: 150, turnCount: 2, duration: 1234 },
    } as unknown as AIProcess;
}

describe('Connect RPC: ServerService usage stats', () => {
    let server: http.Server | undefined;

    afterEach(async () => {
        await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve());
        server = undefined;
    });

    async function start(stats?: ReturnType<typeof createStatsOps>) {
        const handleRpc = createRpcHandler(router => registerServerService(router, {
            getName: () => 'devbox', version: '1', identity: 'id', startedAt: new Date(), ...(stats ? { stats } : {}),
        }));
        server = http.createServer((req, res) => { if (!handleRpc(req, res)) {res.writeHead(404).end();} });
        await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
        const baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
        return createCocClient(ServerService, createCocTransport({ baseUrl }));
    }

    it('aggregates token usage per day and model from every chat, without conversations', async () => {
        const getAllProcesses = vi.fn().mockResolvedValue([
            processWithUsage('p1', 'gpt-5', new Date()),
            processWithUsage('p2', 'claude-sonnet-5', new Date()),
        ]);
        const client = await start(createStatsOps({ getAllProcesses }));
        const res = await client.listTokenUsage({ days: 7 });
        expect(getAllProcesses).toHaveBeenCalledWith({ exclude: ['conversation'] });
        expect(res.models.length).toBeGreaterThan(0);
        expect(res.days).toHaveLength(1);
        const day = res.days[0];
        expect(day.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(day.total?.inputTokens).toBe(200n);
        expect(day.total?.outputTokens).toBe(100n);
        expect(day.total?.turnCount).toBe(4);
        expect(Object.keys(day.byModel).sort()).toEqual([...res.models].sort());
        expect(res.generatedAt && timestampDate(res.generatedAt).getTime()).toBeGreaterThan(0);
    });

    it('passes the viewer time zone through and echoes it', async () => {
        const client = await start(createStatsOps({ getAllProcesses: vi.fn().mockResolvedValue([processWithUsage('p1', 'm', new Date())]) }));
        const res = await client.listTokenUsage({ timeZone: 'America/Los_Angeles' });
        expect(res.timeZone).toBe('America/Los_Angeles');
    });

    it('answers empty usage when there are no chats', async () => {
        const client = await start(createStatsOps({ getAllProcesses: vi.fn().mockResolvedValue([]) }));
        const res = await client.listTokenUsage({});
        expect(res.days).toEqual([]);
        expect(res.models).toEqual([]);
    });

    it('groups turn performance by provider by default and keeps distributions', async () => {
        const queryEvents = vi.fn().mockReturnValue([
            makeTurnEvent(),
            makeTurnEvent({ id: 'p2:0', processId: 'p2', provider: 'copilot', ttftMs: 4000 }),
        ]);
        const client = await start(createStatsOps({ getAllProcesses: vi.fn() }, () => ({ queryEvents }) as unknown as TurnPerformanceStore));
        const res = await client.listTurnPerformance({});
        expect(res.groupBy).toEqual(['provider']);
        expect(res.days).toBeUndefined();
        expect(res.totalEvents).toBe(2);
        expect(res.groups.map(g => g.key.provider?.kind.value)).toEqual(['claude', 'copilot']);
        expect(res.groups[0].ttftMs?.p50).toBe(2000);
        expect(res.groups[0].outputTokens).toBe(400n);
        expect(res.excludedNonCompleted).toBe(0);
        expect(queryEvents).toHaveBeenCalledWith({ days: undefined, processId: undefined, firstTurnOnly: false });
    });

    it('forwards days, first-turn-only and the chat id; numeric keys stay numbers', async () => {
        const queryEvents = vi.fn().mockReturnValue([makeTurnEvent({ turnIndex: 3 })]);
        const client = await start(createStatsOps({ getAllProcesses: vi.fn() }, () => ({ queryEvents }) as unknown as TurnPerformanceStore));
        const res = await client.listTurnPerformance({ days: 7, firstTurnOnly: true, chatId: 'p42', groupBy: ['provider,turnIndex'] });
        expect(queryEvents).toHaveBeenCalledWith({ days: 7, processId: 'p42', firstTurnOnly: true });
        expect(res.days).toBe(7);
        expect(res.groupBy).toEqual(['provider', 'turnIndex']);
        expect(res.groups[0].key.turnIndex?.kind).toEqual({ case: 'numberValue', value: 3 });
    });

    it('rejects an unknown group_by with InvalidArgument naming the valid ones', async () => {
        const queryEvents = vi.fn();
        const client = await start(createStatsOps({ getAllProcesses: vi.fn() }, () => ({ queryEvents }) as unknown as TurnPerformanceStore));
        const err = await client.listTurnPerformance({ groupBy: ['bogus'] }).catch(e => e as ConnectError);
        expect(err).toBeInstanceOf(ConnectError);
        expect((err as ConnectError).code).toBe(Code.InvalidArgument);
        expect((err as ConnectError).message).toContain('bogus');
        expect((err as ConnectError).message).toContain('turnIndex');
        expect(queryEvents).not.toHaveBeenCalled();
    });

    it('answers an empty aggregate when no turn-performance store is wired', async () => {
        const client = await start(createStatsOps({ getAllProcesses: vi.fn() }));
        const res = await client.listTurnPerformance({});
        expect(res.groups).toEqual([]);
        expect(res.totalEvents).toBe(0);
    });

    it('is Unimplemented on a server without stats', async () => {
        const client = await start();
        const err = await client.listTokenUsage({}).catch(e => e as ConnectError);
        expect((err as ConnectError).code).toBe(Code.Unimplemented);
    });
});
