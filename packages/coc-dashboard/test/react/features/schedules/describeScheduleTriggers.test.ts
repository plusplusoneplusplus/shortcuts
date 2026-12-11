import { describe, it, expect } from 'vitest';
import { describeScheduleTriggers } from '../../../../src/react/features/schedules/scheduleTypes';

describe('describeScheduleTriggers', () => {
    it('lists the cron description and the API trigger', () => {
        expect(describeScheduleTriggers({ cronDescription: 'Every day at 9:00 AM', api: { createdAt: 'x' } }))
            .toBe('Every day at 9:00 AM · API');
        expect(describeScheduleTriggers({ cronDescription: 'Hourly', api: null })).toBe('Hourly');
        expect(describeScheduleTriggers({ cronDescription: null, api: { createdAt: 'x' } })).toBe('API');
    });

    it('says the schedule runs by hand when it has no trigger', () => {
        expect(describeScheduleTriggers({ cronDescription: null, api: null })).toBe('Run by hand');
    });
});
