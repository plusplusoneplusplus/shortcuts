/** Threads coc-server archived (`rust/server/src/services/project_upkeep.rs`) leave the `project_threads` list. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { createProjectThreadsTool } from '../../../src/server/llm-tools/project-threads-tool';

const OLD = '2026-10-01T00:00:00.000Z';
const RECENT = '2026-12-10T00:00:00.000Z';
const PROJECT = 'group-p';

describe('archived project threads', () => {
    let dir: string;
    let store: SqliteProcessStore;

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thread-archiver-'));
        store = new SqliteProcessStore({ dbPath: path.join(dir, 'processes.db') });
        await store.registerWorkspace({ id: PROJECT, name: 'P', rootPath: path.join(dir, 'p') });
    });

    afterEach(() => {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    async function chat(id: string, status: AIProcess['status'], at: string) {
        await store.addProcess({
            id, type: 'chat', status, promptPreview: id, fullPrompt: id,
            startTime: new Date(at), endTime: status === 'running' ? undefined : new Date(at),
            metadata: { type: 'chat', workspaceId: PROJECT },
            lastEventAt: new Date(at),
        } as AIProcess);
    }

    it('drops archived threads from project_threads and its resolved count', async () => {
        await chat('orchestrator', 'running', RECENT);
        await chat('old-1', 'cancelled', OLD);
        await chat('old-2', 'cancelled', OLD);
        await chat('recent', 'cancelled', RECENT);
        await chat('open', 'completed', RECENT);
        const tool = createProjectThreadsTool({
            projectId: PROJECT, orchestratorProcessId: 'orchestrator', store,
            threads: { list: async () => [] }, readMarks: () => ({ adoptedAt: '2026-11-01T00:00:00.000Z' }),
        });
        const read = async () => await tool.handler({ include_resolved: true } as never, {} as never) as {
            threads: Array<{ processId?: string }>; resolvedCount: number; archivedCount?: number; resolved: Array<{ processId?: string }>;
        };
        const before = await read();
        expect(before.resolvedCount).toBe(3);
        expect(before.archivedCount).toBeUndefined();

        store.archiveProcesses(['old-1', 'old-2']);

        const after = await read();
        expect(after.threads.map(row => row.processId)).toEqual(['open']);
        expect(after.resolved.map(row => row.processId)).toEqual(['recent']);
        expect(after.resolvedCount).toBe(1);
        expect(after.archivedCount).toBe(2);
        // Archived threads stay readable.
        expect((await store.getProcess('old-1'))?.archived).toBe(true);
    });
});
