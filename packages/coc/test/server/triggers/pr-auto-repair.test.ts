/**
 * Auto-fix on by default for project threads' PRs: armed once per
 * (origin, PR, chat) with the ci-and-conflicts scope, only for project
 * thread workspaces (repo groups and sandboxes), never when turned off.
 */
import { describe, it, expect, vi } from 'vitest';
import { NativeDatabase as Database } from '@plusplusoneplusplus/coc-native';
import { autoArmPrRepair, autoArmPrRepairs, isProjectThreadWorkspace } from '../../../src/server/triggers/pr-auto-repair';
import type { CreateTriggerFn } from '../../../src/server/triggers/create-trigger-service';
import type { Trigger } from '../../../src/server/triggers/trigger-types';

const SANDBOX = 'sandbox-abc123';
const target = { originId: 'github_example_repo', prId: '42' };

function fakeCreate(): CreateTriggerFn & { mock: { calls: unknown[][] } } {
    return vi.fn(async (workspaceId: string, body: Record<string, unknown>) => ({
        id: 't1', workspaceId, processId: body.processId as string, status: 'active',
        event: { ...(body.event as object), pollIntervalMs: 60_000, lastSeenChecks: {} },
        action: { type: 'send-message', processId: body.processId as string, prompt: '', mode: 'autopilot' },
        inFlight: false, createdAt: '', expiresAt: null, lastTickAt: null, nextTickAt: null, revision: 0,
    }) as Trigger) as never;
}

describe('autoArmPrRepair', () => {
    it('treats repo-group and sandbox chats as project threads', () => {
        expect(isProjectThreadWorkspace(SANDBOX)).toBe(true);
        expect(isProjectThreadWorkspace('ws_plain')).toBe(false);
        expect(isProjectThreadWorkspace(undefined)).toBe(false);
    });

    it('arms CI & conflicts once per PR and chat, so turning it off sticks', async () => {
        const db = new Database(':memory:');
        const createTrigger = fakeCreate();
        const deps = { getDatabase: () => db, createTrigger };
        const first = await autoArmPrRepair(deps, SANDBOX, 'queue_task1', target);
        expect(first.armed).toBe(true);
        expect(createTrigger.mock.calls[0]).toEqual([SANDBOX, {
            processId: 'queue_task1',
            event: { type: 'condition-monitor', monitor: 'ci-failure', originId: target.originId, prId: '42', repairScope: 'ci-and-conflicts' },
        }, true]);
        // Same chat by its bare task id: already armed once, even if the person deleted the watch since.
        expect(await autoArmPrRepair(deps, SANDBOX, 'task1', target)).toEqual({ armed: false, reason: 'already-armed-once' });
        // Another PR still arms.
        expect(await autoArmPrRepairs(deps, SANDBOX, 'task1', [target, { ...target, prId: '43' }])).toBe(1);
        expect(createTrigger).toHaveBeenCalledTimes(2);
    });

    it('does nothing when the setting is off, outside projects, or for orchestrators', async () => {
        const db = new Database(':memory:');
        const createTrigger = fakeCreate();
        expect(await autoArmPrRepair({ getDatabase: () => db, createTrigger, enabled: () => false }, SANDBOX, 'p', target))
            .toEqual({ armed: false, reason: 'disabled' });
        expect(await autoArmPrRepair({ getDatabase: () => db, createTrigger }, 'ws_plain', 'p', target))
            .toEqual({ armed: false, reason: 'not-project-thread' });
        expect(await autoArmPrRepair({ getDatabase: () => db, createTrigger, isOrchestrator: () => true }, SANDBOX, 'p', target))
            .toEqual({ armed: false, reason: 'orchestrator' });
        expect(createTrigger).not.toHaveBeenCalled();
    });

    it('never throws and retries later when arming fails', async () => {
        const db = new Database(':memory:');
        const createTrigger = vi.fn().mockRejectedValueOnce(new Error('not bound')).mockImplementation(fakeCreate());
        const deps = { getDatabase: () => db, createTrigger: createTrigger as unknown as CreateTriggerFn };
        expect(await autoArmPrRepair(deps, SANDBOX, 'p', target)).toEqual({ armed: false, reason: 'failed', error: 'not bound' });
        expect((await autoArmPrRepair(deps, SANDBOX, 'p', target)).armed).toBe(true);
    });
});
