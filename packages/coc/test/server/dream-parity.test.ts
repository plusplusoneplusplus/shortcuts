/**
 * Replays the idle checks of coc-native's
 * `rust/core/tests/fixtures/dreams/golden.json` (what the dream logic answered
 * before it moved to Rust) through the process-store reads coc keeps.
 */

import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import type { ProcessStore, QueuedTask } from '@plusplusoneplusplus/forge';
import type { DreamStore } from '@plusplusoneplusplus/coc-native';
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

describe('dream parity with the pre-port TypeScript', () => {
    for (const testCase of golden.idle.filter((c: any) => c.defaultMinIdleMs === null)) {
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
                expect(error).toBe("Workspace 'ws-1' has no chats to dream about");
            } else {
                expect(error).toBeUndefined();
                expect(text(result)).toBe(text(testCase.result));
            }
        });
    }
});
