/** Cron helper cases the schedule form relies on: interval parsing, descriptions and the example list. */
import { describe, it, expect } from 'vitest';
import { CRON_EXAMPLES, describeCron, parseCronToInterval } from '../../../src/react/utils/cron';

describe('parseCronToInterval', () => {
    it('parses minutes interval: */5 * * * *', () => {
        expect(parseCronToInterval('*/5 * * * *')).toEqual({ mode: 'interval', value: '5', unit: 'minutes' });
    });

    it('parses hours interval: 0 */2 * * *', () => {
        expect(parseCronToInterval('0 */2 * * *')).toEqual({ mode: 'interval', value: '2', unit: 'hours' });
    });

    it('parses days interval: 0 0 */3 * *', () => {
        expect(parseCronToInterval('0 0 */3 * *')).toEqual({ mode: 'interval', value: '3', unit: 'days' });
    });

    it('returns cron mode for complex expressions', () => {
        expect(parseCronToInterval('0 9 * * 1-5')).toEqual({ mode: 'cron' });
    });

    it('returns cron mode for non-interval patterns', () => {
        expect(parseCronToInterval('30 8 1 * *')).toEqual({ mode: 'cron' });
    });

    it('returns cron mode for malformed cron (wrong field count)', () => {
        expect(parseCronToInterval('* * *')).toEqual({ mode: 'cron' });
    });

    it('returns cron mode for 6-field cron', () => {
        expect(parseCronToInterval('0 0 */1 * * *')).toEqual({ mode: 'cron' });
    });

    it('handles */1 for single-unit intervals', () => {
        expect(parseCronToInterval('*/1 * * * *')).toEqual({ mode: 'interval', value: '1', unit: 'minutes' });
        expect(parseCronToInterval('0 */1 * * *')).toEqual({ mode: 'interval', value: '1', unit: 'hours' });
        expect(parseCronToInterval('0 0 */1 * *')).toEqual({ mode: 'interval', value: '1', unit: 'days' });
    });

    it('handles extra whitespace', () => {
        expect(parseCronToInterval('  */10  *  *  *  *  ')).toEqual({ mode: 'interval', value: '10', unit: 'minutes' });
    });

    it('returns cron mode for weekly schedule: 0 0 * * 0', () => {
        expect(parseCronToInterval('0 0 * * 0')).toEqual({ mode: 'cron' });
    });
});

describe('describeCron', () => {
    it('returns "Every minute" for * * * * *', () => {
        expect(describeCron('* * * * *')).toBe('Every minute');
    });

    it('returns "Every N minutes" for */N patterns', () => {
        expect(describeCron('*/5 * * * *')).toBe('Every 5 minutes');
        expect(describeCron('*/1 * * * *')).toBe('Every 1 minute');
        expect(describeCron('*/30 * * * *')).toBe('Every 30 minutes');
    });

    it('returns "Every N hours" for 0 */N patterns', () => {
        expect(describeCron('0 */6 * * *')).toBe('Every 6 hours');
        expect(describeCron('0 */1 * * *')).toBe('Every 1 hour');
    });

    it('returns "Every hour" for 0 * * * *, and the minute otherwise', () => {
        expect(describeCron('0 * * * *')).toBe('Every hour');
        expect(describeCron('59 * * * *')).toBe('Every hour at :59');
        expect(describeCron('5 * * * *')).toBe('Every hour at :05');
    });

    it('returns "Every day at HH:MM" for fixed time patterns', () => {
        expect(describeCron('0 9 * * *')).toBe('Every day at 09:00');
        expect(describeCron('30 14 * * *')).toBe('Every day at 14:30');
        expect(describeCron('0 0 * * *')).toBe('Every day at 00:00');
    });

    it('returns "Weekdays at HH:MM" for 1-5 dow', () => {
        expect(describeCron('0 9 * * 1-5')).toBe('Weekdays at 09:00');
        expect(describeCron('59 23 * * 1-5')).toBe('Weekdays at 23:59');
        expect(describeCron('0 10 * * 0,6')).toBe('Weekends at 10:00');
        expect(describeCron('0 10 * * 6,7')).toBe('Weekends at 10:00');
    });

    it('returns weekday name for single dow', () => {
        expect(describeCron('0 0 * * 0')).toBe('Every Sunday at 00:00');
        expect(describeCron('0 9 * * 7')).toBe('Every Sunday at 09:00');
        expect(describeCron('0 8 * * 1')).toBe('Every Monday at 08:00');
        expect(describeCron('0 17 * * 5')).toBe('Every Friday at 17:00');
    });

    it('returns monthly description for fixed dom', () => {
        expect(describeCron('0 12 1 * *')).toBe('1st of every month at 12:00');
        expect(describeCron('0 0 2 * *')).toBe('2nd of every month at 00:00');
        expect(describeCron('0 0 3 * *')).toBe('3rd of every month at 00:00');
        expect(describeCron('0 9 15 * *')).toBe('15th of every month at 09:00');
    });

    it('returns empty string for unrecognized patterns', () => {
        expect(describeCron('0 9 * 1 *')).toBe('');
        expect(describeCron('5 */2 * * 1-5')).toBe('');
        expect(describeCron('invalid')).toBe('');
        expect(describeCron('')).toBe('');
    });

    it('handles extra whitespace in input', () => {
        expect(describeCron('  * * * * *  ')).toBe('Every minute');
        expect(describeCron('0  9  *  *  *')).toBe('Every day at 09:00');
    });
});

describe('CRON_EXAMPLES', () => {
    it('exports at least 6 examples', () => {
        expect(CRON_EXAMPLES.length).toBeGreaterThanOrEqual(6);
    });

    it('every example has label and expr', () => {
        for (const ex of CRON_EXAMPLES) {
            expect(ex.label).toBeTruthy();
            expect(ex.expr).toBeTruthy();
        }
    });

    it('every example expression has 5 fields', () => {
        for (const ex of CRON_EXAMPLES) {
            expect(ex.expr.trim().split(/\s+/).length).toBe(5);
        }
    });

    it('every example is described by describeCron (non-empty)', () => {
        for (const ex of CRON_EXAMPLES) {
            expect(describeCron(ex.expr)).not.toBe('');
        }
    });
});
