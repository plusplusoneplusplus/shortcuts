/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { DATE_DIVIDER_GAP_MS, DateDivider, dateDividerFor, dateDividerLabel } from '../../../../src/react/features/chat/conversation/DateDivider';

const now = new Date(2026, 11, 12, 17, 0);
const at = (d: Date) => d.toISOString();

describe('dateDividerLabel', () => {
    it('says Today, Yesterday, a short date, or a date with the year', () => {
        expect(dateDividerLabel(new Date(2026, 11, 12, 9, 7), now)).toBe('Today at 9:07 AM');
        expect(dateDividerLabel(new Date(2026, 11, 11, 21, 30), now)).toBe('Yesterday at 9:30 PM');
        expect(dateDividerLabel(new Date(2026, 11, 3, 8, 0), now)).toBe('Dec 3 at 8:00 AM');
        expect(dateDividerLabel(new Date(2025, 0, 2, 8, 0), now)).toBe('Jan 2, 2025 at 8:00 AM');
    });
});

describe('dateDividerFor', () => {
    const t0 = new Date(2026, 11, 12, 9, 0);
    it('dates the first turn', () => {
        expect(dateDividerFor({ role: 'user', timestamp: at(t0) }, undefined)?.getTime()).toBe(t0.getTime());
    });
    it('dates a user turn after a long pause or on a new day, not a quick reply', () => {
        const later = new Date(t0.getTime() + DATE_DIVIDER_GAP_MS);
        expect(dateDividerFor({ role: 'user', timestamp: at(later) }, { timestamp: at(t0) })).not.toBeNull();
        expect(dateDividerFor({ role: 'user', timestamp: at(new Date(t0.getTime() + 60_000)) }, { timestamp: at(t0) })).toBeNull();
        const nextDay = new Date(2026, 11, 13, 9, 5);
        expect(dateDividerFor({ role: 'user', timestamp: at(nextDay) }, { timestamp: at(new Date(2026, 11, 12, 23, 59)) })).not.toBeNull();
    });
    it('never splits an assistant reply from its question, and skips undated turns', () => {
        expect(dateDividerFor({ role: 'assistant', timestamp: at(new Date(t0.getTime() + 2 * DATE_DIVIDER_GAP_MS)) }, { timestamp: at(t0) })).toBeNull();
        expect(dateDividerFor({ role: 'user' }, undefined)).toBeNull();
        expect(dateDividerFor({ role: 'user', timestamp: at(t0) }, {})).toBeNull();
    });
});

describe('DateDivider', () => {
    it('renders a labelled separator', () => {
        render(<DateDivider date={new Date()} />);
        expect(screen.getByRole('separator').getAttribute('aria-label')).toMatch(/^Today at /);
    });
});
