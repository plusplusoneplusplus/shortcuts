/**
 * Thread reminders in the Threads panel: the Reminder set group, the row
 * menu's Remind me choices, and when a stored reminder still applies.
 */

import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import {
    groupThreads,
    reminderLabel,
    threadMenuItems,
    ThreadList,
    REMINDER_GROUP,
    type ThreadItem,
} from '../../../../src/react/features/projects-shell/ThreadList';
import { activeReminder } from '../../../../src/react/features/projects-shell/ProjectView';

const NOW = Date.parse('2026-12-15T12:00:00Z');
const row = (id: string, extra: Partial<ThreadItem> = {}): ThreadItem => ({
    id, title: id, subtitle: '', state: 'done', activityAt: '2026-12-15T10:00:00Z', ...extra,
});

describe('groupThreads with reminders', () => {
    it('puts set-aside threads only under Reminder set, soonest first, collapsed', () => {
        const groups = groupThreads([
            row('idle'),
            row('later', { remindAt: '2026-12-22T00:00:00Z' }),
            row('soon', { remindAt: '2026-12-16T00:00:00Z' }),
        ], '');
        expect(groups.map(g => [g.label, g.items.map(i => i.id)])).toEqual([
            ['Idle', ['idle']],
            [REMINDER_GROUP, ['soon', 'later']],
        ]);
        expect(groups[1].collapsed).toBe(true);
    });
});

describe('threadMenuItems reminders', () => {
    const actions = { onMark: vi.fn(), onRemind: vi.fn() };

    it('offers the Remind me choices on an open thread and Cancel reminder on a set-aside one', () => {
        expect(threadMenuItems(row('a'), actions, null).map(i => i.id)).toEqual(['resolve', 'remind-1', 'remind-3', 'remind-7']);
        expect(threadMenuItems(row('a', { remindAt: '2026-12-16T00:00:00Z' }), actions, null).map(i => i.label)).toEqual(['Resolve', 'Cancel reminder']);
    });

    it('offers no reminder on a resolved thread or without the action', () => {
        expect(threadMenuItems(row('a', { resolved: true }), actions, null).map(i => i.id)).toEqual(['resolve']);
        expect(threadMenuItems(row('a'), { onMark: vi.fn() }, null).map(i => i.id)).toEqual(['resolve']);
    });

    it('calls onRemind with the chosen days from the row menu', () => {
        const onRemind = vi.fn();
        render(<ThreadList items={[row('t1')]} actions={{ onOpen: vi.fn(), onRemind }} />);
        fireEvent.click(screen.getByLabelText(/More actions|Thread actions|More/i, { selector: 'button' }));
        fireEvent.click(screen.getByText('Remind me in 3 days'));
        expect(onRemind).toHaveBeenCalledWith('t1', 3);
    });
});

describe('activeReminder', () => {
    const mark = { at: '2026-12-15T11:00:00Z', remindAt: '2026-12-18T00:00:00Z' };

    it('holds while not due and nothing happened since it was set', () => {
        expect(activeReminder(mark, { state: 'done', activityAt: '2026-12-15T10:00:00Z' }, NOW)).toBe(mark.remindAt);
    });

    it('lapses when due, on new activity, or while the thread works or waits', () => {
        expect(activeReminder(mark, { state: 'done' }, Date.parse('2026-12-18T00:00:01Z'))).toBeUndefined();
        expect(activeReminder(mark, { state: 'done', activityAt: '2026-12-15T11:30:00Z' }, NOW)).toBeUndefined();
        expect(activeReminder(mark, { state: 'working' }, NOW)).toBeUndefined();
        expect(activeReminder(mark, { state: 'needs-you' }, NOW)).toBeUndefined();
        expect(activeReminder({ at: mark.at }, { state: 'done' }, NOW)).toBeUndefined();
    });
});

describe('reminderLabel', () => {
    it('is a weekday within the week and a date beyond it', () => {
        expect(reminderLabel('2026-12-17T12:00:00Z', NOW)).toMatch(/^[A-Z][a-z]{2}/);
        expect(reminderLabel('2026-12-30T12:00:00Z', NOW)).toMatch(/30/);
        expect(reminderLabel('nope', NOW)).toBe('');
    });
});
