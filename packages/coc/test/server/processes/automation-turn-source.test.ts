import { describe, expect, it } from 'vitest';
import { readPrAutoFixSource } from '../../../src/server/processes/automation-turn-source';

describe('readPrAutoFixSource', () => {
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
