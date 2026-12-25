/**
 * A deleted sandbox ends the pull request watches of its workspace.
 */

import { describe, it, expect, vi } from 'vitest';
import { endWorkspaceWatches, SANDBOX_DELETED_STATUS } from '../../../src/server/triggers/trigger-ops';
import type { Trigger } from '../../../src/server/triggers/trigger-types';

vi.mock('@plusplusoneplusplus/coc-native', () => ({
    changeTriggerStatus: (trigger: Trigger, target: Trigger['status']) => {
        trigger.status = target;
        return { arm: false, emit: 'trigger-disarmed' };
    },
    removeTrigger: vi.fn(),
}));

function watch(id: string, workspaceId: string, status: Trigger['status']): Trigger {
    return {
        id, workspaceId, processId: 'chat', status,
        event: { type: 'condition-monitor', monitor: 'ci-failure', originId: 'o', prId: '1', pollIntervalMs: 60_000, lastSeenChecks: {} },
        action: { type: 'send-message', processId: 'chat', prompt: 'fix', mode: 'autopilot' },
        inFlight: false, createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z', lastTickAt: null, nextTickAt: null,
    };
}

describe('endWorkspaceWatches', () => {
    it('disarms the live watches of the workspace with the reason, and no other', () => {
        const rows = [watch('a', 'sandbox-1', 'active'), watch('b', 'sandbox-1', 'paused'), watch('c', 'sandbox-1', 'expired'), watch('d', 'sandbox-2', 'active')];
        const store = { getByWorkspace: (id: string) => rows.filter(row => row.workspaceId === id), update: vi.fn() };
        const manager = { disarm: vi.fn(), arm: vi.fn() };
        const emit = vi.fn();

        endWorkspaceWatches({ store, manager, emit } as never, 'sandbox-1');

        expect(rows.map(row => row.status)).toEqual(['disarmed', 'disarmed', 'expired', 'active']);
        expect(rows[0].event).toMatchObject({ repairStatus: SANDBOX_DELETED_STATUS });
        expect(rows[2].event).not.toHaveProperty('repairStatus');
        expect(manager.disarm).toHaveBeenCalledTimes(2);
        expect(emit).toHaveBeenCalledTimes(2);
    });
});
