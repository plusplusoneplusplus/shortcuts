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

    it('says the schedule runs by hand when it has no trigger', () => {
        expect(describeScheduleTriggers({ cronDescription: null, api: null, events: [] })).toBe('Run by hand');
    });
});
