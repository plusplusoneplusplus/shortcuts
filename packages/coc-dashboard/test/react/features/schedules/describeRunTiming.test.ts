import { describe, it, expect } from 'vitest';
import { describeRunTiming } from '../../../../src/react/features/schedules/scheduleTypes';

const now = new Date(2026, 11, 23, 9, 30);
const at = (hours: number, day = 23) => new Date(2026, 11, day, hours, 0).toISOString();

describe('describeRunTiming', () => {
    it('says when a time was missed and why', () => {
        const missed = { status: 'missed', startedAt: at(1), error: 'CoC was not running' };
        expect(describeRunTiming(missed, now)).toMatch(/^Missed at 1:00\sAM: CoC was not running$/);
        const yesterday = { ...missed, startedAt: at(1, 22), error: 'The computer was asleep' };
        expect(describeRunTiming(yesterday, now)).toMatch(/^Missed at Dec 22, 1:00\sAM: The computer was asleep$/);
    });

    it('says a run started late, and when it was due', () => {
        const due = at(9);
        const late = { status: 'completed', startedAt: at(9), summary: `Late: due at ${due}. CoC was not running` };
        expect(describeRunTiming(late, now)).toMatch(/^Late: due at 9:00\sAM\. CoC was not running$/);
    });

    it('says nothing for other runs', () => {
        expect(describeRunTiming({ status: 'completed', startedAt: at(9), summary: 'built' }, now)).toBeNull();
        expect(describeRunTiming({ status: 'failed', startedAt: at(9), error: 'no luck' }, now)).toBeNull();
    });
});
