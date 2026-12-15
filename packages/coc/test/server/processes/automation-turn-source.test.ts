import { describe, expect, it } from 'vitest';
import { readAutomationTurnSource, readPrAutoFixSource } from '../../../src/server/processes/automation-turn-source';

describe('readAutomationTurnSource', () => {
    it('keeps the PR auto-fix marker of a trigger context', () => {
        const prAutoFix = { kind: 'conflict', prNumber: '1623', prUrl: 'https://github.com/o/r/pull/1623' };
        expect(readAutomationTurnSource({ source: 'trigger', triggerId: 't1', deliveryId: 'd1', prAutoFix }))
            .toEqual({ source: 'trigger', triggerId: 't1', deliveryId: 'd1', prAutoFix });
    });

    it('drops the marker on any other source and leaves user context alone', () => {
        const prAutoFix = { kind: 'ci', prNumber: '1' };
        expect(readAutomationTurnSource({ source: 'cron', cronId: 'c', prAutoFix })).toEqual({ source: 'cron', cronId: 'c' });
        expect(readAutomationTurnSource({ prAutoFix })).toBeUndefined();
        expect(readAutomationTurnSource({ source: 'chat', prAutoFix })).toBeUndefined();
    });
});

describe('readPrAutoFixSource', () => {
    it('accepts the CI shape with a failing count', () => {
        expect(readPrAutoFixSource({ kind: 'ci', prNumber: ' 1602 ', failingChecks: 3, extra: 'x' }))
            .toEqual({ kind: 'ci', prNumber: '1602', failingChecks: 3 });
    });

    it('rejects malformed markers and unsafe or wrong-kind fields', () => {
        expect(readPrAutoFixSource(undefined)).toBeUndefined();
        expect(readPrAutoFixSource('ci')).toBeUndefined();
        expect(readPrAutoFixSource({ kind: 'deploy', prNumber: '1' })).toBeUndefined();
        expect(readPrAutoFixSource({ kind: 'ci', prNumber: '' })).toBeUndefined();
        expect(readPrAutoFixSource({ kind: 'ci', prNumber: 7 })).toBeUndefined();
        expect(readPrAutoFixSource({ kind: 'conflict', prNumber: '1', prUrl: 'javascript:alert(1)', failingChecks: 2 }))
            .toEqual({ kind: 'conflict', prNumber: '1' });
        expect(readPrAutoFixSource({ kind: 'ci', prNumber: '1', failingChecks: -1 })).toEqual({ kind: 'ci', prNumber: '1' });
        expect(readPrAutoFixSource({ kind: 'ci', prNumber: '1', failingChecks: 1.5 })).toEqual({ kind: 'ci', prNumber: '1' });
    });
});
