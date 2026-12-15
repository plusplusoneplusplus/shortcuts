import { describe, expect, it } from 'vitest';
import type { Trigger } from '@plusplusoneplusplus/coc-shared/coc';
import { resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-shared/git/origin-id';
import { findPrWatch, prAutoFixLine, prAutoFixState, sandboxPrOriginId } from '../../../../src/react/shared/link-chips/PrAutoFix';

function watch(overrides: Partial<Trigger> = {}, event: Record<string, unknown> = {}): Trigger {
    return {
        id: 't1', workspaceId: 'sandbox-abc', processId: 'p1', status: 'active',
        event: { type: 'condition-monitor', monitor: 'ci-failure', originId: 'o', prId: '42', pollIntervalMs: 0,
            lastSeenChecks: {}, repairScope: 'ci-and-conflicts', ...event },
        action: { type: 'send-message', processId: 'p1', prompt: '', mode: 'autopilot' },
        inFlight: false, createdAt: '', expiresAt: null, lastTickAt: null, nextTickAt: null, revision: 0,
        ...overrides,
    } as Trigger;
}

describe('PR auto-fix model', () => {
    it("finds the chat's live watch for the PR only", () => {
        const mine = watch();
        expect(findPrWatch([watch({ processId: 'other' }), watch({ status: 'disarmed' }), watch({}, { prId: '7' }), mine], 'p1', '42')).toBe(mine);
        expect(findPrWatch([], 'p1', '42')).toBeNull();
    });

    it('shows off, on, fixing, gave up and paused', () => {
        expect(prAutoFixLine(null)).toEqual({ text: 'Auto-fix off', tone: 'neutral' });
        expect(prAutoFixLine(watch())).toEqual({ text: 'Auto-fix on (CI & conflicts)', tone: 'pass' });
        expect(prAutoFixLine(watch({}, { repairScope: 'ci' })).text).toBe('Auto-fix on (CI only)');
        expect(prAutoFixLine(watch({ inFlight: true }, { repairStatus: 'Repairing confirmed merge conflict' })))
            .toEqual({ text: 'Auto-fix: fixing merge conflict…', tone: 'running' });
        expect(prAutoFixLine(watch({}, { repairGaveUp: true, repairStatus: 'Conflict repair retry budget exhausted; human action required' })))
            .toEqual({ text: 'Auto-fix gave up: Conflict repair retry budget exhausted', tone: 'fail' });
        expect(prAutoFixState(watch({ status: 'paused' }))).toBe('paused');
    });

    it('keys a sandbox PR by the same origin the server binds it under', () => {
        expect(sandboxPrOriginId('sandbox-abc', 'https://github.com/acme/app/pull/12'))
            .toBe(resolveCanonicalOriginId({ workspaceId: 'sandbox-abc', remoteUrl: 'https://github.com/acme/app' }));
        expect(sandboxPrOriginId('sandbox-abc', 'https://dev.azure.com/org/proj/_git/repo/pullrequest/5'))
            .toBe(resolveCanonicalOriginId({ workspaceId: 'sandbox-abc', remoteUrl: 'https://dev.azure.com/org/proj' }));
        expect(sandboxPrOriginId('sandbox-abc', 'https://example.com/x')).toBeNull();
    });
});
