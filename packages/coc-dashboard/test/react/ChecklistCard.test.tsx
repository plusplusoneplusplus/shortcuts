/**
 * The AI's progress checklist (`update_checklist` tool): the latest list read
 * from the transcript, and the card that shows it.
 */
import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { checklistFromCall, isChecklistToolName, latestChecklist } from '../../src/react/features/chat/conversation/checklist';
import { ChecklistCard, visibleSteps } from '../../src/react/features/chat/conversation/ChecklistCard';
import type { ClientConversationTurn, ClientToolCall } from '../../src/react/types/dashboard';

const call = (args: unknown, overrides: Partial<ClientToolCall> = {}): ClientToolCall => ({
    id: `c-${JSON.stringify(args).length}`, toolName: 'update_checklist', args, status: 'completed', ...overrides,
});
const reply = (calls: ClientToolCall[]): ClientConversationTurn => ({
    role: 'assistant', content: 'Working.',
    timeline: calls.map(toolCall => ({ type: 'tool-complete' as const, timestamp: '', toolCall })),
});
const user: ClientConversationTurn = { role: 'user', content: 'Fix it', timeline: [] };
const steps = (...statuses: Array<'done' | 'in_progress' | 'pending'>) => statuses.map((status, i) => ({ text: `Step ${i + 1}`, status }));

describe('checklist model', () => {
    it('matches the bare and MCP-bridged tool names', () => {
        expect(isChecklistToolName('update_checklist')).toBe(true);
        expect(isChecklistToolName('mcp__coc_llm_tools__update_checklist')).toBe(true);
        expect(isChecklistToolName('checklist')).toBe(false);
    });

    it('reads a completed call, parsing string args and dropping bad steps', () => {
        expect(checklistFromCall(call('{"title":" Fix ","steps":[{"text":"A","status":"done"},{"text":"","status":"done"},{"text":"B","status":"later"}]}')))
            .toEqual({ title: 'Fix', steps: [{ text: 'A', status: 'done' }] });
        expect(checklistFromCall(call({ steps: steps('done') }, { status: 'failed' }))).toBeNull();
        expect(checklistFromCall(call({ steps: [] }))).toBeNull();
        // Stored transcripts carry the tool's name as `name`.
        const stored = { id: 's', name: 'update_checklist', args: { steps: steps('done') }, status: 'completed' } as unknown as ClientToolCall;
        expect(checklistFromCall(stored)?.steps).toHaveLength(1);
    });

    it('takes the latest list across the transcript', () => {
        const turns = [user, reply([call({ steps: steps('in_progress', 'pending') })]), user, reply([call({ steps: steps('done', 'in_progress') }), call({ steps: steps('done', 'done') }, { status: 'failed' })])];
        expect(latestChecklist(turns)?.steps.map(s => s.status)).toEqual(['done', 'in_progress']);
        expect(latestChecklist([user, reply([])])).toBeNull();
    });
});

describe('ChecklistCard', () => {
    it('shows the title, progress and each step with its status', () => {
        render(<ChecklistCard checklist={{ title: 'Fix export', steps: steps('done', 'in_progress', 'pending') }} />);
        expect(screen.getByText('Fix export')).toBeTruthy();
        expect(screen.getByTestId('chat-checklist-count').textContent).toBe('1 of 3 done');
        expect(screen.getAllByTestId('chat-checklist-step').map(el => el.getAttribute('data-status'))).toEqual(['done', 'in_progress', 'pending']);
        expect(screen.queryByTestId('chat-checklist-toggle')).toBeNull();
    });

    it('folds a long list around the current step behind Show N more', () => {
        render(<ChecklistCard checklist={{ steps: steps('done', 'done', 'done', 'in_progress', 'pending', 'pending', 'pending', 'pending') }} />);
        expect(screen.getAllByTestId('chat-checklist-step').map(el => el.textContent)).toEqual(['Done: Step 3', 'In progress: Step 4', 'Not started: Step 5', 'Not started: Step 6', 'Not started: Step 7']);
        fireEvent.click(screen.getByText('Show 3 more'));
        expect(screen.getAllByTestId('chat-checklist-step')).toHaveLength(8);
        fireEvent.click(screen.getByText('Show less'));
        expect(screen.getAllByTestId('chat-checklist-step')).toHaveLength(5);
    });

    it('shows the last steps once everything is done', () => {
        expect(visibleSteps(steps('done', 'done', 'done', 'done', 'done', 'done', 'done')).map(s => s.text)).toEqual(['Step 3', 'Step 4', 'Step 5', 'Step 6', 'Step 7']);
        expect(visibleSteps(steps('in_progress', 'pending', 'pending', 'pending', 'pending', 'pending')).map(s => s.text)[0]).toBe('Step 1');
    });
});
