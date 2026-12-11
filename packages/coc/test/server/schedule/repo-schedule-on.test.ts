import { describe, it, expect } from 'vitest';
import { parseOnBlock, repoOnBlockError, toOnBlock } from '../../../src/server/schedule/repo-schedule-on';

describe('parseOnBlock', () => {
    it('reads schedule and event entries with string, list and operator filters', () => {
        const result = parseOnBlock({
            schedule: ' 0 9 * * 1-5 ',
            pull_request: { types: ['opened', 'ready_for_review'], base: 'main', labels: { not_one_of: ['skip-review'] }, author: ['a', 'b'] },
            release: null,
        });
        expect(result).toEqual({ ok: true, value: {
            cron: '0 9 * * 1-5',
            events: [
                { event: 'pull_request', actions: ['opened', 'ready_for_review'], filters: [
                    { field: 'base', op: 'equals', value: 'main' },
                    { field: 'labels', op: 'not_one_of', value: ['skip-review'] },
                    { field: 'author', op: 'one_of', value: ['a', 'b'] },
                ] },
                { event: 'release' },
            ],
        } });
    });

    it('treats a missing block as no triggers', () => {
        expect(parseOnBlock(undefined)).toEqual({ ok: true, value: { events: [] } });
    });

    it.each([
        [['x'], 'on must be a map'],
        [{ schedule: 5 }, 'on.schedule must be a cron string'],
        [{ push: null }, 'on.push is not supported'],
        [{ issues: 'opened' }, 'on.issues must be a map'],
        [{ issues: { types: 'opened' } }, 'on.issues.types must be a list'],
        [{ issues: { title: { like: 'x' } } }, 'on.issues.title must be'],
        [{ issues: { types: ['merged'] } }, 'actions must be a list of'],
        [{ release: { base: 'main' } }, 'on.filters[0].field'],
    ])('rejects %j', (raw, error) => {
        const result = parseOnBlock(raw);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error).toContain(error);
    });
});

describe('toOnBlock', () => {
    it('round-trips through parseOnBlock', () => {
        const entry = {
            cron: '0 9 * * *',
            events: [
                { event: 'pull_request' as const, actions: ['opened'], filters: [
                    { field: 'base' as const, op: 'equals' as const, value: 'main' },
                    { field: 'labels' as const, op: 'one_of' as const, value: ['a'] },
                    { field: 'title' as const, op: 'matches' as const, value: '^fix' },
                ] },
                { event: 'issues' as const },
            ],
        };
        const block = toOnBlock(entry);
        expect(block).toEqual({
            schedule: '0 9 * * *',
            pull_request: { types: ['opened'], base: 'main', labels: ['a'], title: { matches: '^fix' } },
            issues: null,
        });
        expect(parseOnBlock(block)).toEqual({ ok: true, value: entry });
    });

    it('is undefined with no timer and no events', () => {
        expect(toOnBlock({})).toBeUndefined();
    });

    it('repoOnBlockError flags two triggers of one kind', () => {
        expect(repoOnBlockError([{ event: 'issues' }, { event: 'release' }])).toBeNull();
        expect(repoOnBlockError([{ event: 'issues' }, { event: 'issues' }])).toContain('on.issues');
        expect(repoOnBlockError(undefined)).toBeNull();
    });
});
