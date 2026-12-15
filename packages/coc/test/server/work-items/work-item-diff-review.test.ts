import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { WorkItemOps } from '../../../src/server/work-items/work-item-ops';
import { callWorkItemOp } from '../helpers/work-item-ops-request';
import { createWorkItemCrudOps } from '../../../src/server/work-items/work-item-crud-ops';
import { SqliteWorkItemStore } from '../../../src/server/work-items/work-item-store';
import { sharedTestDatabase } from '../../helpers/test-database';

let tmpDir: string;
let store: SqliteWorkItemStore;
let ops: Partial<WorkItemOps> | undefined;

const REPO_ID = 'test-repo';

function makeOps(): Partial<WorkItemOps> {
    const ops: Partial<WorkItemOps> = {};
    Object.assign(ops, createWorkItemCrudOps({ workItemStore: store, processStore: { getWorkspaces: async () => [] } as any }));
    return ops;
}



async function request(
    method: string,
    urlPath: string,
    body?: unknown,
): Promise<{ status: number; body: any }> {
    return callWorkItemOp(ops!, method, urlPath, body);
}

/** Helper: create work item and transition to aiDone. */
async function createAiDoneItem(planContent = '# Original plan'): Promise<string> {
    const created = await request('POST', `/api/workspaces/${REPO_ID}/work-items`, {
        title: 'Review item',
        plan: { content: planContent },
    });
    const id = created.body.id;
    await request('PATCH', `/api/workspaces/${REPO_ID}/work-items/${id}`, { status: 'planning' });
    await request('PATCH', `/api/workspaces/${REPO_ID}/work-items/${id}`, { status: 'readyToExecute' });
    await request('PATCH', `/api/workspaces/${REPO_ID}/work-items/${id}`, { status: 'executing' });
    await request('PATCH', `/api/workspaces/${REPO_ID}/work-items/${id}`, { status: 'aiDone' });
    return id;
}

beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'coc-wi-diff-'));
    store = new SqliteWorkItemStore({ dataDir: tmpDir, db: sharedTestDatabase(tmpDir) });
    ops = makeOps();
});

afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('request-changes with source=diff-comments', () => {
    it('uses "Diff Review Comments" heading when source is diff-comments', async () => {
        const itemId = await createAiDoneItem();
        const res = await request('POST', `/api/workspaces/${REPO_ID}/work-items/${itemId}/request-changes`, {
            comments: [
                '[src/auth.ts:42] Missing null check (code: `user.name`)',
                '[src/api.ts:10] Should validate input',
            ],
            source: 'diff-comments',
        });

        expect(res.status).toBe(200);
        expect(res.body.plan.content).toContain('## Diff Review Comments (to address)');
        expect(res.body.plan.content).toContain('[src/auth.ts:42]');
        expect(res.body.plan.content).toContain('[src/api.ts:10]');
        expect(res.body.plan.summary).toContain('diff review comment');
    });

    it('uses standard heading when source is not specified', async () => {
        const itemId = await createAiDoneItem();
        const res = await request('POST', `/api/workspaces/${REPO_ID}/work-items/${itemId}/request-changes`, {
            comments: ['Fix something'],
        });

        expect(res.status).toBe(200);
        expect(res.body.plan.content).toContain('## Review Comments (to address)');
        expect(res.body.plan.content).not.toContain('Diff Review');
    });

    it('transitions to readyToExecute after diff comment review', async () => {
        const itemId = await createAiDoneItem();
        await request('POST', `/api/workspaces/${REPO_ID}/work-items/${itemId}/request-changes`, {
            comments: ['[file.ts:1] Fix this'],
            source: 'diff-comments',
        });

        const detail = await request('GET', `/api/workspaces/${REPO_ID}/work-items/${itemId}`);
        expect(detail.body.status).toBe('readyToExecute');
    });

    it('increments plan version correctly', async () => {
        const itemId = await createAiDoneItem();
        const res = await request('POST', `/api/workspaces/${REPO_ID}/work-items/${itemId}/request-changes`, {
            comments: ['[file.ts:1] Issue'],
            source: 'diff-comments',
        });

        expect(res.body.newVersion).toBe(2);
        expect(res.body.plan.version).toBe(2);
    });

    it('appends diff comments to existing plan content', async () => {
        const itemId = await createAiDoneItem('# My Plan\n\n- Step 1\n- Step 2');
        const res = await request('POST', `/api/workspaces/${REPO_ID}/work-items/${itemId}/request-changes`, {
            comments: ['[src/index.ts:5] Add error handling (code: `doSomething()`)'],
            source: 'diff-comments',
        });

        expect(res.body.plan.content).toMatch(/# My Plan/);
        expect(res.body.plan.content).toMatch(/- Step 1/);
        expect(res.body.plan.content).toMatch(/## Diff Review Comments/);
        expect(res.body.plan.content).toMatch(/\[src\/index\.ts:5\]/);
    });

    it('rejects when status is not aiDone', async () => {
        const created = await request('POST', `/api/workspaces/${REPO_ID}/work-items`, {
            title: 'Not ready',
        });
        const id = created.body.id;

        const res = await request('POST', `/api/workspaces/${REPO_ID}/work-items/${id}/request-changes`, {
            comments: ['[file.ts:1] Issue'],
            source: 'diff-comments',
        });
        expect(res.status).toBe(400);
    });

    it('rejects empty comments even with source flag', async () => {
        const itemId = await createAiDoneItem();
        const res = await request('POST', `/api/workspaces/${REPO_ID}/work-items/${itemId}/request-changes`, {
            comments: [],
            source: 'diff-comments',
        });
        expect(res.status).toBe(400);
    });
});
