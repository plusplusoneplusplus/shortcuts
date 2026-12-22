import { describe, it, expect } from 'vitest';
import { intervalToCron } from '../../../src/react/utils/cron';

describe('intervalToCron', () => {
    it('converts minutes interval', () => {
        expect(intervalToCron('5', 'minutes')).toBe('*/5 * * * *');
    });
    it('converts hours interval', () => {
        expect(intervalToCron('2', 'hours')).toBe('0 */2 * * *');
    });
    it('converts days interval', () => {
        expect(intervalToCron('3', 'days')).toBe('0 0 */3 * *');
    });
    it('defaults to 1 for invalid value', () => {
        expect(intervalToCron('', 'hours')).toBe('0 */1 * * *');
    });
    it('defaults to hours for unknown unit', () => {
        expect(intervalToCron('1', 'weeks')).toBe('0 */1 * * *');
    });
});
