/**
 * Mock-AI cold resume & concurrent resume edge cases for
 * POST /api/queue/:id/resume-chat.
 *
 * Uses createMockProcessStore + vi.mock for getCopilotSDKService to avoid
 * flaky setTimeout dependencies. Placed in a separate file from
 * resume-chat.test.ts because vi.mock at module level would conflict with
 * the existing real-store describe blocks.
 *
 * Uses port 0 (OS-assigned) for test isolation.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// ============================================================================
// Module-level mock: inject mock SDK service before any import resolves it
// ============================================================================

import { createMockSDKService } from '../helpers/mock-sdk-service';
import { createMockProcessStore } from '../helpers/mock-process-store';
import { toQueueProcessId } from '@plusplusoneplusplus/forge';

const sdkMocks = createMockSDKService();

vi.mock('@plusplusoneplusplus/coc-agent-sdk', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-agent-sdk')>();
    return {
        ...actual,
        sdkServiceRegistry: { getOrThrow: () => sdkMocks.service },
    };
});

import { createExecutionServer } from '../../src/server/index';
import type { AIProcess, ConversationTurn } from '@plusplusoneplusplus/forge';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import { isQueueWireRequest, queueRequest } from '../helpers/queue-rpc-request';

// ============================================================================
// Helpers
// ============================================================================

function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    // The queue read/control routes are gone: run the old wire over ChatService.
    if (isQueueWireRequest(url, options.method)) {return queueRequest(url, url, options).then(r => Object.assign({ headers: {} }, r));}
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const req = http.request(
            {
                hostname: parsed.hostname,
                port: parsed.port,
                path: parsed.pathname + parsed.search,
                method: options.method || 'GET',
                headers: options.headers,
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () => {
                    resolve({
                        status: res.statusCode || 0,
                        headers: res.headers,
                        body: Buffer.concat(chunks).toString('utf-8'),
                    });
                });
            }
        );
        req.on('error', reject);
        if (options.body) {
            req.write(options.body);
        }
        req.end();
    });
}

function postJSON(url: string, data?: unknown) {
    return request(url, {
        method: 'POST',
        body: data ? JSON.stringify(data) : undefined,
        headers: { 'Content-Type': 'application/json' },
    });
}

// ============================================================================
// Tests — POST /api/queue/:id/resume-chat (mock store)
// ============================================================================

describe('POST /api/queue/:id/resume-chat (mock store)', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let server: ExecutionServer;
    let dataDir: string;

    beforeEach(async () => {
        sdkMocks.resetAll();
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-chat-mock-'));
        store = createMockProcessStore();
        server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });
    });

    afterEach(async () => {
        await server.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    /**
     * Enqueues a chat task and waits for the executor to create the process
     * in the mock store. Returns taskId and processId.
     */
    async function enqueueChatTask(): Promise<{ taskId: string; processId: string }> {
        const res = await postJSON(`${server.url}/api/queue`, {
            type: 'chat',
            payload: { kind: 'chat', prompt: 'Hello world', workingDirectory: dataDir },
            config: {},
            displayName: 'Test Chat',
        });
        expect(res.status).toBe(201);
        const body = JSON.parse(res.body);
        const taskId = body.task.id;
        const processId = toQueueProcessId(taskId);

        // In this module-level mocked server setup, provider/AI failures can
        // make queue execution finish before ProcessLifecycleRunner persists a
        // process. The resume route under test only needs a completed task plus
        // a process record, so seed a minimal terminal process when the mocked
        // enqueue path does not.
        let proc: AIProcess | undefined;
        for (let attempt = 0; attempt < 10; attempt++) {
            proc = store.processes.get(processId);
            if (proc && proc.status !== 'running') break;
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        if (!proc) {
            proc = {
                id: processId,
                type: 'chat',
                status: 'completed',
                startTime: new Date(),
                endTime: new Date(),
                promptPreview: 'Hello world',
                fullPrompt: 'Hello world',
                workingDirectory: dataDir,
                title: 'Test Chat',
                metadata: {
                    type: 'chat',
                    queueTaskId: taskId,
                    workspaceId: dataDir,
                    provider: 'copilot',
                },
            } as AIProcess;
            await store.addProcess(proc);
        }

        return { taskId, processId };
    }

    it('resumes via warm path even when sdkSessionId is null (session always alive)', async () => {
        const { taskId, processId } = await enqueueChatTask();

        // Override process: null sdkSessionId + conversation history
        const existing = store.processes.get(processId)!;
        store.processes.set(processId, {
            ...existing,
            status: 'completed',
            sdkSessionId: null as any,
            conversationTurns: [
                { role: 'user', content: 'Hello', timestamp: new Date(), turnIndex: 0, timeline: [] },
                { role: 'assistant', content: 'Hi', timestamp: new Date(), turnIndex: 1, timeline: [] },
            ] as ConversationTurn[],
        });

        const res = await postJSON(
            `${server.url}/api/queue/${encodeURIComponent(taskId)}/resume-chat`,
            { message: 'Follow up' }
        );

        // With keepalive removed, isSessionAlive always returns true,
        // so the warm resume path is taken regardless of sdkSessionId
        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.resumed).toBe(true);
        expect(body.processId).toBe(processId);
    });

    it('returns 409 when two simultaneous resume requests target the same process', async () => {
        const { taskId, processId } = await enqueueChatTask();

        // Override process: valid sdkSessionId + conversation history
        const existing = store.processes.get(processId)!;
        store.processes.set(processId, {
            ...existing,
            status: 'completed',
            sdkSessionId: 'sdk-sess-concurrent',
            conversationTurns: [
                { role: 'user', content: 'Q', timestamp: new Date(), turnIndex: 0, timeline: [] },
            ] as ConversationTurn[],
        });

        // Pause request 1 at the getProcess call so request 2 can arrive while
        // request 1 is in-flight (pid is already in resumeInProgress).
        // Use Promise-based signaling (not polling) so the test is deterministic
        // under parallel load: the signal fires the exact moment the mock is entered,
        // guaranteeing pid is already in resumeInProgress when request 2 fires.
        //
        // Only pause the resume route's own call. The route reads the task's
        // workspace id and calls getProcess(pid, wsId); fire-and-forget callers
        // that may still be running here — notably the title generator kicked off
        // by task completion — call getProcess(processId) with the id alone.
        // Keying the pause on the caller (the resume route's own stack frame,
        // rather than "whichever call lands first" or the argument count, since
        // forge's getProcessInfo also passes a workspace argument) means a stray
        // background call can never consume the pause and let both requests slip
        // past the 409 guard.
        let signalRequest1AtPause!: () => void;
        const request1AtPause = new Promise<void>(r => { signalRequest1AtPause = r; });
        let releaseRequest1!: () => void;
        const request1Release = new Promise<void>(r => { releaseRequest1 = r; });
        let request1Paused = false;
        // Background callers (title generator, executors) read through
        // getProcessInfo; give the mock its own so those reads never land in
        // the paused getProcess below.
        (store as any).getProcessInfo = async (id: string) => store.processes.get(id);
        store.getProcess = vi.fn().mockImplementation(
            async (id: string, ...rest: unknown[]) => {
                const isResumeRouteCall = rest.length > 0 && (new Error().stack ?? '').includes('queue-follow-up');
                if (isResumeRouteCall && !request1Paused) {
                    request1Paused = true;
                    signalRequest1AtPause(); // signal: pid is in resumeInProgress
                    await request1Release;  // hold until test releases us
                }
                return store.processes.get(id);
            }
        );

        const url = `${server.url}/api/queue/${encodeURIComponent(taskId)}/resume-chat`;

        // Start request 1; it will suspend at the paused getProcess
        const req1Promise = postJSON(url, { message: 'Request 1' });

        // Wait until request 1 is definitely paused inside getProcess.
        // At this point pid is guaranteed to be in resumeInProgress.
        await request1AtPause;

        // Now send request 2 — pid is in resumeInProgress, so handler returns 409
        const req2Promise = postJSON(url, { message: 'Request 2' });

        // Await request 2 first (it resolves quickly via the 409 path)
        const res2 = await req2Promise;

        // Release request 1 and collect its response
        releaseRequest1();
        const res1 = await req1Promise;

        const statuses = [res1.status, res2.status];
        expect(statuses.some(s => s === 200 || s === 201)).toBe(true);
        expect(statuses.some(s => s === 409 || s === 429 || s === 503)).toBe(true);
    });

    it('warm resumes successfully even when AI is unavailable (no cold path needed)', async () => {
        const { taskId, processId } = await enqueueChatTask();

        // Now disable AI — cold resume would fail, but warm path doesn't need AI
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: false });

        // Override process: null sdkSessionId + conversation history
        const existing = store.processes.get(processId)!;
        store.processes.set(processId, {
            ...existing,
            status: 'completed',
            sdkSessionId: null as any,
            conversationTurns: [
                { role: 'user', content: 'Q', timestamp: new Date(), turnIndex: 0, timeline: [] },
            ] as ConversationTurn[],
        });

        const res = await postJSON(
            `${server.url}/api/queue/${encodeURIComponent(taskId)}/resume-chat`,
            { message: 'Follow up' }
        );

        // With keepalive removed, isSessionAlive always returns true,
        // so the warm resume path is taken — AI availability doesn't matter
        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.resumed).toBe(true);
    });
});
