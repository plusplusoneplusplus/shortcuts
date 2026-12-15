/* @vitest-environment jsdom */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CompactionDivider, isCompactionResultTurn } from '../../src/react/features/chat/conversation/CompactionDivider';

afterEach(() => cleanup());

describe('CompactionDivider', () => {
    it('recognizes only the display-only /compact result turn', () => {
        const content = 'Context compacted — removed 4 messages, freed ~600 tokens';
        expect(isCompactionResultTurn({ role: 'assistant', displayOnly: true, content })).toBe(true);
        expect(isCompactionResultTurn({ role: 'assistant', content })).toBe(false);
        expect(isCompactionResultTurn({ role: 'user', displayOnly: true, content })).toBe(false);
        expect(isCompactionResultTurn({ role: 'assistant', displayOnly: true, content: 'Stopped' })).toBe(false);
    });

    it('renders the label with counts in the hover title and keeps the summary one click away', () => {
        render(<CompactionDivider title="Context compacted — removed 4 messages, freed ~600 tokens" summary="We decided X." />);
        const divider = screen.getByTestId('compaction-divider');
        expect(divider.textContent).toBe('Earlier messages summarized');
        expect(divider.querySelector('[title]')?.getAttribute('title')).toContain('removed 4 messages');
        fireEvent.click(screen.getByTestId('compaction-summary-toggle'));
        expect(screen.getByTestId('compaction-summary-body').textContent).toContain('We decided X.');
    });

    it('shows no summary toggle without a summary', () => {
        render(<CompactionDivider title="t" />);
        expect(screen.queryByTestId('compaction-summary-toggle')).toBeNull();
    });
});
