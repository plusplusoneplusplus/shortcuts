/**
 * Unit tests for orchestrateSubmitCompletion (AC-03).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { orchestrateSubmitCompletion } from '../../../src/server/ralph/orchestrate';
import { RalphSessionStore } from '@plusplusoneplusplus/coc-native';

const WORKSPACE_ID = 'ws-01';
const SESSION_ID = 'sess-01';
const TASK_ID = 'task-01';
const PROCESS_ID = 'proc-01';
const SUBMIT_INDEX = 1;

function makeSubmittedResponse(): string {
    return `PR created.\n\nRALPH_SUBMIT_RESULT\n\`\`\`json\n${JSON.stringify({
        status: 'submitted',
        prUrl: 'https://github.com/acme/repo/pull/42',
        prNumber: 42,
        commitShas: ['aaa111', 'bbb222'],
    }, null, 2)}\n\`\`\``;
}

describe('orchestrateSubmitCompletion', () => {
    let dataDir: string;
    let store: RalphSessionStore;

    beforeEach(async () => {
        dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ralph-submit-orch-'));
        store = new RalphSessionStore({ dataDir });
        await store.initSession(WORKSPACE_ID, SESSION_ID, {
            originalGoal: 'Do the thing.',
            maxIterations: 10,
        });
        // Seed the queued record the submit route writes before the job runs.
        await store.upsertSubmitRecord(WORKSPACE_ID, SESSION_ID, SUBMIT_INDEX, {
            status: 'queued',
            taskId: TASK_ID,
            startedAt: '2026-08-20T00:00:00.000Z',
        });
    });

    async function readSubmit(index = SUBMIT_INDEX) {
        const record = await store.readSessionRecord(WORKSPACE_ID, SESSION_ID);
        return record?.submits?.find(s => s.submitIndex === index);
    }

    async function run(responseText: string): Promise<void> {
        await orchestrateSubmitCompletion({
            workspaceId: WORKSPACE_ID,
            sessionId: SESSION_ID,
            submitIndex: SUBMIT_INDEX,
            taskId: TASK_ID,
            processId: PROCESS_ID,
            responseText,
            dataDir,
        });
    }

    it('marks the record completed with PR metadata on a submitted result', async () => {
        await run(makeSubmittedResponse());

        const submit = await readSubmit();
        expect(submit).toBeDefined();
        expect(submit?.status).toBe('completed');
        expect(submit?.prUrl).toBe('https://github.com/acme/repo/pull/42');
        expect(submit?.prNumber).toBe(42);
        expect(submit?.commitShas).toEqual(['aaa111', 'bbb222']);
        expect(submit?.processId).toBe(PROCESS_ID);
        expect(submit?.taskId).toBe(TASK_ID);
        expect(submit?.completedAt).toBeTruthy();
        expect(submit?.startedAt).toBe('2026-08-20T00:00:00.000Z');
        expect(submit?.error).toBeUndefined();
    });

    it('leaves other submit records untouched', async () => {
        await store.upsertSubmitRecord(WORKSPACE_ID, SESSION_ID, 2, {
            status: 'failed',
            startedAt: '2026-08-19T00:00:00.000Z',
            error: 'earlier failure',
        });

        await run(makeSubmittedResponse());

        const other = await readSubmit(2);
        expect(other?.status).toBe('failed');
        expect(other?.error).toBe('earlier failure');
    });

    it('does not throw when the store cannot persist', async () => {
        await fs.promises.rm(dataDir, { recursive: true, force: true });
        await fs.promises.writeFile(dataDir, 'not a folder');

        await expect(orchestrateSubmitCompletion({
            workspaceId: WORKSPACE_ID,
            sessionId: SESSION_ID,
            submitIndex: SUBMIT_INDEX,
            taskId: TASK_ID,
            processId: PROCESS_ID,
            responseText: makeSubmittedResponse(),
            dataDir,
        })).resolves.toBeUndefined();
    });
});
