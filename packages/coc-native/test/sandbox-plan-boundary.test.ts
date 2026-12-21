import { describe, expect, it } from 'vitest';
import { sandboxParseRequestId, sandboxPlanRequest } from '../src/sandbox-plan';

describe('native sandbox request planning', () => {
    it('plans repos and available repos across the boundary', () => {
        const result = sandboxPlanRequest(
            [{ url: 'https://github.com/a/app.git', baseRef: ' main ', setupCommand: ' npm ci ', readOnly: true }],
            [{ url: 'https://github.com/a/app' }, { url: 'https://github.com/b/app' }],
        );
        expect(result).toMatchObject({ ok: true });
        if (!result.ok) return;
        expect(result.repos[0]).toMatchObject({ name: 'app', baseRef: 'main', setupCommand: 'npm ci', readOnly: true });
        expect(result.available.map(repo => repo.name)).toEqual(['app-2']);
    });

    it('returns the 400 message for bad input, including untyped values', () => {
        expect(sandboxPlanRequest(undefined, undefined)).toEqual({ ok: false, error: 'repos must list at least one repo' });
        expect(sandboxPlanRequest([{ url: 5 }], undefined)).toEqual({ ok: false, error: 'repos[0]: repo url is required' });
        for (const baseRef of [false, 0]) {
            expect(sandboxPlanRequest([{ url: 'https://github.com/a/b', baseRef }], undefined)).toEqual({ ok: false, error: 'repos[0]: baseRef must be a string' });
        }
        expect(sandboxParseRequestId(' k ')).toEqual({ ok: true, value: 'k' });
        expect(sandboxParseRequestId(7)).toMatchObject({ ok: false });
    });
});
