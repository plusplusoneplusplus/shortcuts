/**
 * Server wiring for restart intent: startup turns a run the last shutdown
 * failed into a scheduled restart resume, clears the intent, and close writes
 * a new intent before anything stops. No provider runs: the test closes the
 * server before the resume is due.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { readPendingRestartResume } from '@plusplusoneplusplus/coc-shared/coc';
import { createExecutionServer } from '../../src/server/index';
import {
    readRestartIntent,
    RESTART_INTENT_FILE,
    RESTART_INTERRUPTED_ERROR,
    writeRestartIntent,
} from '../../src/server/processes/restart-intent';

type Server = Awaited<ReturnType<typeof createExecutionServer>>;

const SANDBOX_WS = 'sandbox-sbtest';

describe('restart intent at server startup and shutdown', () => {
    let dataDir: string;
    let server: Server | undefined;
    let store: SqliteProcessStore | undefined;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-intent-server-'));
    });

    afterEach(async () => {
        if (server) await server.close();
        server = undefined;
        store?.close();
        store = undefined;
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    async function seed(processes: AIProcess[]): Promise<void> {
        const store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        try {
            await store.registerWorkspace({ id: SANDBOX_WS, name: 'Sandbox', rootPath: path.join(dataDir, 'sb'), virtual: true });
            for (const proc of processes) await store.addProcess(proc);
        } finally {
            store.close();
        }
    }

    /** Like `coc serve`: the server runs on the data dir's database. */
    const start = () => {
        store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        return createExecutionServer({ port: 0, host: 'localhost', dataDir, store, fileConfig: { cron: { enabled: true } } as any });
    };
    async function stop(): Promise<void> {
        await server?.close();
        server = undefined;
        store?.close();
        store = undefined;
    }

    function failedChat(id: string, shutdownAt: number, overrides: Partial<AIProcess> = {}): AIProcess {
        return {
            id, type: 'clarification', promptPreview: 'fix it', fullPrompt: 'fix it', status: 'failed',
            startTime: new Date(shutdownAt - 60_000), endTime: new Date(shutdownAt + 400),
            error: 'Claude Code process exited with code 143', sdkSessionId: `sess-${id}`,
            metadata: { type: 'chat', provider: 'claude', workspaceId: SANDBOX_WS },
            ...overrides,
        } as AIProcess;
    }

    it('schedules one resume for the run a shutdown failed, then clears the intent; close records a new one', async () => {
        const shutdownAt = Date.now() - 2_000;
        await seed([
            failedChat('queue_cut', shutdownAt),
            failedChat('queue_real', shutdownAt, { endTime: new Date(shutdownAt - 60_000), error: 'Model not available' }),
        ]);
        writeRestartIntent(dataDir, 'restart', [
            { processId: 'queue_cut', taskId: 'cut', workspaceId: SANDBOX_WS, provider: 'claude', interruptedAt: new Date(shutdownAt).toISOString() },
            { processId: 'queue_real', taskId: 'real', workspaceId: SANDBOX_WS, provider: 'claude', interruptedAt: new Date(shutdownAt).toISOString() },
        ], shutdownAt);

        server = await start();
        const live = server.store;
        await vi.waitFor(async () => {
            const cut = await live.getProcess('queue_cut');
            expect(readPendingRestartResume(cut?.metadata as Record<string, unknown>, cut?.status)).toMatchObject({ attempt: 1 });
        }, { timeout: 5_000 });
        await vi.waitFor(() => expect(fs.existsSync(path.join(dataDir, RESTART_INTENT_FILE))).toBe(false), { timeout: 5_000 });

        const cut = await live.getProcess('queue_cut');
        expect(cut?.status).toBe('failed');
        expect(cut?.error).toBe(`${RESTART_INTERRUPTED_ERROR} (Claude Code process exited with code 143)`);
        const real = await live.getProcess('queue_real');
        expect(real?.error).toBe('Model not available');
        expect(real?.metadata?.restartResume).toBeUndefined();
        const firstWakeup = readPendingRestartResume(cut?.metadata as Record<string, unknown>, cut?.status)!.wakeupId;

        await stop();
        // Close wrote an intent before stopping anything (no queue run was in flight).
        expect(readRestartIntent(dataDir)).toMatchObject({ reason: 'shutdown', runs: [], pid: process.pid });

        // A second startup keeps the one pending resume and consumes the new intent.
        server = await start();
        await vi.waitFor(() => expect(fs.existsSync(path.join(dataDir, RESTART_INTENT_FILE))).toBe(false), { timeout: 5_000 });
        const again = await server.store.getProcess('queue_cut');
        expect(readPendingRestartResume(again?.metadata as Record<string, unknown>, again?.status)).toMatchObject({ attempt: 1, wakeupId: firstWakeup });
    }, 30_000);

    it('resumes a running chat the intent left out, once, next to the listed one', async () => {
        // Incident 2026-12-15: a chat continued after Stop was still running but
        // missing from restart-intent.json; it must resume with the listed chat.
        const shutdownAt = Date.now() - 2_000;
        await seed([
            failedChat('queue_listed', shutdownAt),
            failedChat('queue_missed', shutdownAt, { status: 'running', endTime: undefined, error: undefined }),
            failedChat('queue_stopped', shutdownAt, { status: 'cancelling', endTime: undefined, error: undefined }),
        ]);
        writeRestartIntent(dataDir, 'shutdown', [
            { processId: 'queue_listed', taskId: 'listed', workspaceId: SANDBOX_WS, provider: 'claude', interruptedAt: new Date(shutdownAt).toISOString() },
            { processId: 'queue_stopped', taskId: 'stopped', workspaceId: SANDBOX_WS, provider: 'claude', interruptedAt: new Date(shutdownAt).toISOString() },
        ], shutdownAt);

        server = await start();
        const live = server.store;
        await vi.waitFor(async () => {
            for (const id of ['queue_listed', 'queue_missed']) {
                const proc = await live.getProcess(id);
                expect(readPendingRestartResume(proc?.metadata as Record<string, unknown>, proc?.status)).toMatchObject({ attempt: 1 });
            }
        }, { timeout: 5_000 });
        await vi.waitFor(() => expect(fs.existsSync(path.join(dataDir, RESTART_INTENT_FILE))).toBe(false), { timeout: 5_000 });

        const missed = await live.getProcess('queue_missed');
        expect(missed?.status).toBe('failed');
        expect(missed?.error).toMatch(new RegExp(`^${RESTART_INTERRUPTED_ERROR}`));
        const stopped = await live.getProcess('queue_stopped');
        expect(stopped?.status).toBe('cancelled');
        expect(stopped?.metadata?.restartResume).toBeUndefined();
    }, 30_000);
});
