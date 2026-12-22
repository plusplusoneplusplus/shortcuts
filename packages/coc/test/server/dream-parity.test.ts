/**
 * Replays coc-native's `rust/core/tests/fixtures/dreams/golden.json` (what
 * the dream logic answered before it moved to Rust) through the code coc
 * still runs around the native pieces: the conversation selection with each
 * process-store read path, the analyzer run with its AI steps scripted, and
 * the idle check.
 */

import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import type { ProcessStore, QueuedTask } from '@plusplusoneplusplus/forge';
import type { DreamStore } from '@plusplusoneplusplus/coc-native';
import { analyzeDreamConversations } from '../../src/server/dreams/dream-analyzer';
import { selectEligibleDreamConversations } from '../../src/server/dreams/dream-source-selector';
import { DreamRunExecutor } from '../../src/server/dreams/dream-runner';

const nativeEntry = createRequire(__filename).resolve('@plusplusoneplusplus/coc-native');
const nativeRoot = path.resolve(path.dirname(nativeEntry), '..', '..');
const golden: any = JSON.parse(fs.readFileSync(
    path.join(nativeRoot, 'rust', 'core', 'tests', 'fixtures', 'dreams', 'golden.json'), 'utf-8'));

const json = (value: unknown): unknown => (value === undefined ? null : JSON.parse(JSON.stringify(value)));
const text = (value: unknown): string => JSON.stringify(json(value));

function toTurn(t: any): any {
    return { ...t, timestamp: new Date(t.timestamp), ...(t.deletedAt ? { deletedAt: new Date(t.deletedAt) } : {}), timeline: [] };
}

/** The fake process stores the golden's generator read through. */
function selectionStore(mode: string, processes: any[], calls: unknown[]): ProcessStore {
    const turnsById = new Map(processes.map(p => [p.entry.id, p.turns]));
    const entries = processes.map(p => p.entry);
    if (mode === 'summaries') {
        return {
            getProcessSummaries: async (query: unknown) => { calls.push({ getProcessSummaries: json(query) }); return { entries, total: entries.length }; },
            getConversationTurns: async (id: string) => {
                calls.push({ getConversationTurns: id });
                const turns = turnsById.get(id);
                return turns ? turns.map(toTurn) : undefined;
            },
        } as unknown as ProcessStore;
    }
    if (mode === 'recent') {
        return {
            listRecentProcesses: async (query: unknown) => { calls.push({ listRecentProcesses: json(query) }); return entries; },
            getProcess: async (id: string, ws: string) => {
                calls.push({ getProcess: [id, ws] });
                const turns = turnsById.get(id);
                return turns ? { id, conversationTurns: turns.map(toTurn) } : undefined;
            },
        } as unknown as ProcessStore;
    }
    return {
        getAllProcesses: async (query: unknown) => {
            calls.push({ getAllProcesses: json(query) });
            return processes.map(p => ({
                id: p.entry.id, type: p.entry.type, status: p.entry.status, promptPreview: p.entry.promptPreview,
                startTime: new Date(p.entry.startTime), ...(p.entry.endTime ? { endTime: new Date(p.entry.endTime) } : {}),
                ...(p.entry.lastEventAt ? { lastEventAt: new Date(p.entry.lastEventAt) } : {}),
                ...(p.entry.title ? { title: p.entry.title } : {}), ...(p.entry.archived ? { archived: true } : {}),
                metadata: { type: 'chat', workspaceId: p.entry.workspaceId },
                conversationTurns: p.turns.map(toTurn),
            }));
        },
    } as unknown as ProcessStore;
}

describe('dream parity with the pre-port TypeScript', () => {
    for (const testCase of golden.selection) {
        it(`selects conversations: ${testCase.name}`, async () => {
            const calls: unknown[] = [];
            let result: unknown;
            let error: string | undefined;
            try {
                result = await selectEligibleDreamConversations({
                    ...testCase.options,
                    store: selectionStore(testCase.mode, testCase.processes, calls),
                });
            } catch (e) {
                error = (e as Error).message;
            }
            if (testCase.error) {
                expect(error).toBe(testCase.error);
            } else {
                expect(error).toBeUndefined();
                expect(text(result)).toBe(text(testCase.result));
            }
            expect(json(calls)).toEqual(testCase.calls);
        });
    }

    for (const testCase of golden.analyze) {
        it(`analyzes conversations: ${testCase.name}`, async () => {
            const requests: unknown[] = [];
            const started: unknown[] = [];
            const responses = [...testCase.responses];
            let result: unknown;
            let error: string | undefined;
            try {
                result = await analyzeDreamConversations({
                    ...testCase.options,
                    resolveSystemPrompt: section => `system:${section}`,
                    runInternalStep: async request => {
                        requests.push(json({ ...request, onProcessStarted: undefined, signal: undefined }));
                        request.onProcessStarted?.(`${request.purpose}-proc`);
                        return { processId: `${request.purpose}-proc`, response: responses.shift() };
                    },
                    onInternalProcessStarted: (purpose, processId) => started.push([purpose, processId]),
                });
            } catch (e) {
                error = (e as Error).message;
            }
            if (testCase.error) {
                expect(error).toBe(testCase.error);
            } else {
                expect(error).toBeUndefined();
                expect(text(result)).toBe(text(testCase.result));
            }
            expect(requests).toEqual(testCase.requests);
            expect(started).toEqual(testCase.started);
        });
    }

    for (const testCase of golden.idle) {
        it(`checks idleness: ${testCase.name}`, async () => {
            const entry = (id: string, overrides: Record<string, unknown> = {}) => ({
                id, workspaceId: 'ws-1', status: 'running', type: 'chat', startTime: '2026-06-10T00:00:00.000Z', ...overrides,
            });
            const processStore = {
                getProcessSummaries: async (query: { status?: string }) => {
                    if (query.status === 'running') {
                        return { entries: testCase.running.map((r: any) => entry(r.id)), total: testCase.running.length };
                    }
                    return { entries: testCase.latest ? [testCase.latest] : [], total: testCase.latest ? 1 : 0 };
                },
                getConversationTurns: async (id: string) => testCase.running.find((r: any) => r.id === id).turns.map(toTurn),
            } as unknown as ProcessStore;
            const executor = new DreamRunExecutor({
                store: {} as DreamStore,
                processStore,
                runInternalStep: async () => { throw new Error('unused'); },
                resolveSystemPrompt: () => '',
                getDreamsEnabled: () => true,
                getWorkspaceDreamsEnabled: () => true,
                listWorkspaceTasks: () => testCase.tasks as QueuedTask[],
                ...(testCase.defaultMinIdleMs !== null ? { minIdleMs: testCase.defaultMinIdleMs } : {}),
                now: () => new Date(testCase.nowMs),
            });
            let result: unknown;
            let error: string | undefined;
            try {
                result = await executor.checkIdleReadiness(' ws-1 ', testCase.options);
            } catch (e) {
                error = (e as Error).message;
            }
            if (testCase.error) {
                expect(error).toBe(testCase.error);
            } else {
                expect(error).toBeUndefined();
                expect(text(result)).toBe(text(testCase.result));
            }
        });
    }
});
