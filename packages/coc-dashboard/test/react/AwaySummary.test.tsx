/**
 * "While you were away": thread results that came while the user was gone
 * fold into one card grouped Needs you / Done / Still working.
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { THREAD_RESULT_INSTRUCTIONS, THREAD_RESULT_PREFIX, THREAD_RESULTS_INSTRUCTIONS } from '@plusplusoneplusplus/coc-shared/coc';
import { awayDuration, awayGroup, awayLead, buildAwaySummary, type AwayTurnLike } from '../../src/react/features/chat/conversation/awaySummary';
import { AwaySummaryCard } from '../../src/react/features/chat/conversation/AwaySummaryCard';
import { RelayThreadProvider, type RelayThreadHost } from '../../src/react/features/chat/conversation/relayThreadContext';

afterEach(cleanup);

const T0 = Date.UTC(2026, 11, 20, 9, 0);
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

function result(turnIndex: number, minutes: number, fields: Record<string, unknown>): AwayTurnLike {
    return { role: 'user', turnIndex, timestamp: at(minutes), content: `${THREAD_RESULT_INSTRUCTIONS}\n\n${THREAD_RESULT_PREFIX}\n${JSON.stringify(fields)}` };
}

function batch(turnIndex: number, minutes: number, results: Record<string, unknown>[]): AwayTurnLike {
    return { role: 'user', turnIndex, timestamp: at(minutes), content: `${THREAD_RESULTS_INSTRUCTIONS}\n\n${THREAD_RESULT_PREFIX}\n${JSON.stringify({ title: 'x', summary: 'y', results })}` };
}

const reply = (turnIndex: number, minutes: number, extra: Partial<AwayTurnLike> = {}): AwayTurnLike =>
    ({ role: 'assistant', turnIndex, timestamp: at(minutes), content: 'Update.', ...extra });
const typed = (turnIndex: number, minutes: number): AwayTurnLike => ({ role: 'user', turnIndex, timestamp: at(minutes), content: 'Hi' });

const ci = (outcome: string, extra: Record<string, unknown> = {}) => ({
    title: 'Fix CI', outcome, summary: 'All green.\nDetails', thread: { workspaceId: 'w', processId: 'p1', threadId: 't1' }, links: ['#repos/w/chats/p1'], ...extra,
});

describe('buildAwaySummary', () => {
    const turns = [
        typed(0, 0), reply(1, 1),
        result(2, 10, ci('running', { summary: 'Opened PR', pullRequests: [{ name: 'PR 7', url: 'https://github.com/o/r/pull/7', state: 'open' }] })),
        reply(3, 11),
        batch(4, 20, [
            { title: 'Add tests', outcome: 'waiting', summary: 'Which branch?', askBatchId: 'b1', thread: { workspaceId: 'w', threadId: 't2' }, links: [] },
            ci('completed', { pullRequests: [{ name: 'PR 7', url: 'https://github.com/o/r/pull/7', state: 'merged' }] }),
        ]),
        reply(5, 21),
    ];

    it('folds what came while away and groups each thread by its latest report', () => {
        const summary = buildAwaySummary(turns, T0 + 5 * 60_000, T0 + 60 * 60_000)!;
        expect(summary.turnIndices).toEqual([2, 3, 4, 5]);
        expect(summary.resultCount).toBe(3);
        expect(summary.rows.map(row => [row.title, row.group])).toEqual([['Add tests', 'needsYou'], ['Fix CI', 'done']]);
        const fix = summary.rows[1];
        expect(fix.updates).toHaveLength(2);
        expect(fix.line).toBe('All green.');
        expect(fix.href).toBe('#repos/w/chats/p1');
        expect(fix.pullRequests).toEqual([{ label: 'PR 7', url: 'https://github.com/o/r/pull/7', state: 'merged' }]);
        expect(summary.rows[0]).toMatchObject({ waiting: true, askBatchId: 'b1', threadId: 't2' });
        expect(summary.lead).toBe('1 finished and 1 needs you.');
    });

    it('stops at a message the user typed, at the return time, and at a reply still streaming', () => {
        expect(buildAwaySummary([result(1, 10, ci('completed')), typed(2, 11), result(3, 12, ci('completed'))], T0, T0 + 3600_000)).toBeNull();
        expect(buildAwaySummary(turns, T0 + 5 * 60_000, T0 + 15 * 60_000)).toBeNull();
        const live = [...turns.slice(0, 5), reply(5, 21, { streaming: true })];
        expect(buildAwaySummary(live, T0 + 5 * 60_000, T0 + 60 * 60_000)!.turnIndices).toEqual([2, 3, 4]);
    });

    it('needs two results', () => {
        expect(buildAwaySummary([result(1, 10, ci('completed')), reply(2, 11)], T0, T0 + 3600_000)).toBeNull();
    });

    it('words the lead, groups and duration', () => {
        expect(awayLead([{ group: 'done' }, { group: 'done' }, { group: 'needsYou' }, { group: 'working' }, { group: 'working' }]))
            .toBe('2 finished, 1 needs you, and 2 are still working.');
        expect(awayGroup('failed')).toBe('needsYou');
        expect(awayGroup('running')).toBe('working');
        expect(awayGroup('completed')).toBe('done');
        expect(awayDuration(0, 35 * 60_000)).toBe('35 m');
        expect(awayDuration(0, 134 * 60_000)).toBe('2 h 14 m');
    });
});

describe('AwaySummaryCard', () => {
    const summary = buildAwaySummary([
        result(1, 10, ci('completed')),
        result(2, 20, { title: 'Docs', outcome: 'failed', reason: 'No space left', thread: { threadId: 't3' }, links: [] }),
        reply(3, 21),
    ], T0, T0 + 3600_000)!;

    it('shows the lead and groups, and opens a thread to its updates', () => {
        let expanded = false;
        render(<AwaySummaryCard summary={summary} expanded={expanded} onToggle={() => { expanded = !expanded; }} />);
        expect(screen.getByTestId('away-lead').textContent).toBe('1 finished and 1 needs you.');
        expect(screen.getByTestId('away-group-needsYou').textContent).toContain('Docs');
        expect(screen.getByTestId('away-group-done').textContent).toContain('All green.');
        expect(screen.queryByTestId('away-thread-updates')).toBeNull();
        fireEvent.click(screen.getAllByTestId('away-thread-row')[1].querySelector('button')!);
        expect(screen.getByTestId('away-thread-updates').textContent).toContain('All green.');
        expect(screen.getByTestId('away-open-thread').getAttribute('href')).toBe('#repos/w/chats/p1');
        expect(screen.getByTestId('away-toggle').textContent).toContain('Show all 3 messages');
        fireEvent.click(screen.getByTestId('away-toggle'));
        expect(expanded).toBe(true);
    });

    it('collapses to its header when expanded', () => {
        render(<AwaySummaryCard summary={summary} expanded onToggle={() => {}} />);
        expect(screen.queryByTestId('away-lead')).toBeNull();
        expect(screen.getByTestId('away-toggle').textContent).toContain('Show summary');
    });

    it('regroups a completed thread after its last PR progress report and updates when the listing changes', () => {
        const reported = buildAwaySummary([
            result(1, 10, ci('running', { pullRequests: [{ url: 'https://github.com/o/r/pull/7', state: 'open' }] })),
            result(2, 20, { title: 'Docs', outcome: 'waiting', thread: { threadId: 't3' } }),
        ], T0, T0 + 3600_000)!;
        const host = (group: 'working' | 'done'): RelayThreadHost => ({
            titleFor: () => undefined,
            open: () => false,
            groupFor: thread => thread.threadId === 't1' ? group : undefined,
            pullRequestsFor: thread => thread.threadId === 't1'
                ? [{ name: 'app', url: 'https://github.com/o/r/pull/7', state: 'merged' }]
                : undefined,
        });
        const { rerender } = render(<RelayThreadProvider value={host('working')}><AwaySummaryCard summary={reported} expanded={false} onToggle={() => {}} /></RelayThreadProvider>);
        expect(screen.getByTestId('away-group-working').textContent).toContain('Fix CI');
        rerender(<RelayThreadProvider value={host('done')}><AwaySummaryCard summary={reported} expanded={false} onToggle={() => {}} /></RelayThreadProvider>);
        expect(screen.queryByTestId('away-group-working')).toBeNull();
        expect(screen.getByTestId('away-group-done').textContent).toContain('Fix CI');
        expect(screen.getByTestId('away-group-done').textContent).toContain('PR 7 merged');
        expect(screen.getByTestId('away-group-needsYou').textContent).toContain('Docs');
        expect(screen.getByTestId('away-lead').textContent).toBe('1 finished and 1 needs you.');
    });

    it('does not show an old waiting question after the listed thread resumes', () => {
        const reported = buildAwaySummary([
            result(1, 10, ci('waiting', { askBatchId: 'old' })),
            result(2, 20, { title: 'Docs', outcome: 'completed', thread: { threadId: 't3' } }),
        ], T0, T0 + 3600_000)!;
        const host: RelayThreadHost = { titleFor: () => undefined, open: () => false, groupFor: () => 'working' };
        render(<RelayThreadProvider value={host}><AwaySummaryCard summary={reported} expanded={false} onToggle={() => {}} /></RelayThreadProvider>);
        expect(screen.getByTestId('away-group-working').textContent).toContain('Fix CI');
        expect(screen.queryByTestId('thread-question-card')).toBeNull();
        expect(screen.queryByTestId('away-group-needsYou')).toBeNull();
    });
});
