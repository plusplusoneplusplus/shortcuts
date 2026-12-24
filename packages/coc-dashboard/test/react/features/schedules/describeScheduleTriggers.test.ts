import { describe, it, expect } from 'vitest';
import { describeScheduleTriggers } from '../../../../src/react/features/schedules/scheduleTypes';

describe('describeScheduleTriggers', () => {
    it('lists the cron description and the API trigger', () => {
        expect(describeScheduleTriggers({ cronDescription: 'Every day at 9:00 AM', api: { createdAt: 'x' }, events: [] }))
            .toBe('Every day at 9:00 AM · API');
        expect(describeScheduleTriggers({ cronDescription: 'Hourly', api: null, events: [] })).toBe('Hourly');
        expect(describeScheduleTriggers({ cronDescription: null, api: { createdAt: 'x' }, events: [] })).toBe('API');
    });

    it('lists repo-event triggers between the cron and the API trigger', () => {
        expect(describeScheduleTriggers({
            cronDescription: 'Hourly',
            api: { createdAt: 'x' },
            events: [{ event: 'pull_request', actions: ['opened'], filters: [{ field: 'base', op: 'equals', value: 'main' }] }],
        })).toBe('Hourly · PR opened · base main · API');
    });

    it('adds the server clock only when its zone differs from the viewer\u2019s', () => {
        const base = { cronDescription: 'Every day at 09:00', api: null, events: [], nextRun: '2026-12-16T09:00:00Z' };
        const viewer = Intl.DateTimeFormat().resolvedOptions().timeZone;
        expect(describeScheduleTriggers({ ...base, cronTimeZone: viewer })).toBe('Every day at 09:00');
        expect(describeScheduleTriggers(base)).toBe('Every day at 09:00');
        expect(describeScheduleTriggers({ ...base, cronTimeZone: viewer === 'Asia/Tokyo' ? 'UTC' : 'Asia/Tokyo' })).toContain(' your time)');
    });

    it('says "never runs" only for an expression that does not run; a saved one that still runs is not called that', () => {
        const base = { cronDescription: null, api: null, events: [], cronError: 'A step needs a range' };
        expect(describeScheduleTriggers({ ...base })).toContain('Never runs');
        const kept = describeScheduleTriggers({ ...base, cronStillRuns: true });
        expect(kept).not.toContain('Never runs');
        expect(kept).toContain('A step needs a range');
    });

    it('says the schedule runs by hand when it has no trigger', () => {
        expect(describeScheduleTriggers({ cronDescription: null, api: null, events: [] })).toBe('Run by hand');
    });
});
