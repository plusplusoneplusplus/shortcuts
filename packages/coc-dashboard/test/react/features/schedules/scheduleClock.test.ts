import { describe, expect, it } from 'vitest';
import { describeClockNote, describeNextRun, describeScheduleClock } from '../../../../src/react/features/schedules/scheduleClock';

const base = { locale: 'en-US', now: new Date('2026-12-15T16:45:00Z') };

describe('describeScheduleClock', () => {
    it('leaves the text alone when the zones are equal', () => {
        expect(describeScheduleClock('Every day at 09:00', { ...base, serverZone: 'UTC', viewerZone: 'UTC' })).toBe('Every day at 09:00');
        expect(describeScheduleClock('Every day at 09:00', { ...base, serverZone: 'America/Los_Angeles', viewerZone: 'America/Los_Angeles' })).toBe('Every day at 09:00');
    });

    it('leaves the text alone when the server zone is unknown or there is no clock time', () => {
        expect(describeScheduleClock('Every day at 09:00', { ...base, serverZone: '', viewerZone: 'UTC' })).toBe('Every day at 09:00');
        expect(describeScheduleClock('Every 5 minutes', { ...base, serverZone: 'UTC', viewerZone: 'America/Los_Angeles' })).toBe('Every 5 minutes');
    });

    it('shows both clocks when the zones differ', () => {
        expect(describeScheduleClock('Every day at 09:00', { ...base, serverZone: 'UTC', viewerZone: 'America/Los_Angeles' }))
            .toBe('Every day at 09:00 UTC (1:00 AM your time)');
    });

    it('handles half-hour zones in both directions', () => {
        expect(describeScheduleClock('Every day at 09:00', { ...base, serverZone: 'UTC', viewerZone: 'Asia/Kolkata' }))
            .toBe('Every day at 09:00 UTC (2:30 PM your time)');
        expect(describeScheduleClock('Every day at 09:00', { ...base, serverZone: 'Asia/Kolkata', viewerZone: 'UTC' }))
            .toBe('Every day at 09:00 GMT+5:30 (3:30 AM your time)');
    });

    it('says when the viewer\u2019s day differs, except for daily schedules', () => {
        expect(describeScheduleClock('Every Monday at 05:00', { ...base, serverZone: 'UTC', viewerZone: 'America/Los_Angeles' }))
            .toBe('Every Monday at 05:00 UTC (9:00 PM your time, the day before)');
        expect(describeScheduleClock('Weekdays at 23:00', { ...base, serverZone: 'UTC', viewerZone: 'Asia/Tokyo' }))
            .toBe('Weekdays at 23:00 UTC (8:00 AM your time, the next day)');
    });

    it('uses the offset in force on the next run across a daylight saving change', () => {
        const opts = { serverZone: 'UTC', viewerZone: 'America/Los_Angeles', locale: 'en-US' };
        // Winter: PST (UTC-8). Summer: PDT (UTC-7). The US change is on 2027-03-14.
        expect(describeScheduleClock('Every day at 09:00', { ...opts, nextRun: '2027-03-13T09:00:00Z' })).toBe('Every day at 09:00 UTC (1:00 AM your time)');
        expect(describeScheduleClock('Every day at 09:00', { ...opts, nextRun: '2027-03-15T09:00:00Z' })).toBe('Every day at 09:00 UTC (2:00 AM your time)');
    });

    it('uses the offset for today when there is no next run', () => {
        const opts = { serverZone: 'UTC', viewerZone: 'America/Los_Angeles', locale: 'en-US' };
        expect(describeScheduleClock('Every day at 09:00', { ...opts, now: new Date('2027-03-13T12:00:00Z') })).toContain('(1:00 AM your time)');
        expect(describeScheduleClock('Every day at 09:00', { ...opts, now: new Date('2027-03-20T12:00:00Z') })).toContain('(2:00 AM your time)');
    });

    it('treats zones with the same offset on the run day as equal', () => {
        expect(describeScheduleClock('Every day at 09:00', { ...base, serverZone: 'Europe/London', viewerZone: 'UTC' })).toBe('Every day at 09:00');
    });
});

describe('describeNextRun', () => {
    it('gives the exact time in the viewer zone, plus the server zone when different', () => {
        expect(describeNextRun('2026-12-16T09:00:00Z', { serverZone: 'UTC', viewerZone: 'America/Los_Angeles', locale: 'en-US' }))
            .toBe('Next run: Wed, Dec 16, 2026, 1:00 AM PST (Wed, Dec 16, 2026, 9:00 AM UTC on the server)');
        expect(describeNextRun('2026-12-16T09:00:00Z', { serverZone: 'UTC', viewerZone: 'UTC', locale: 'en-US' }))
            .toBe('Next run: Wed, Dec 16, 2026, 9:00 AM UTC');
    });

    it('returns nothing without a valid time', () => {
        expect(describeNextRun(null, { serverZone: 'UTC' })).toBeUndefined();
    });
});

describe('describeClockNote', () => {
    it('names the clock', () => {
        expect(describeClockNote({ serverZone: 'UTC', viewerZone: 'America/Los_Angeles', ...base })).toBe('Times use the server\u2019s clock (UTC, UTC), not your local time.');
        expect(describeClockNote({ serverZone: 'UTC', viewerZone: 'UTC', ...base })).toBe('Times use the server\u2019s clock (UTC), the same as yours.');
        expect(describeClockNote({ ...base })).toBe('Times use the server\u2019s clock.');
    });
});
